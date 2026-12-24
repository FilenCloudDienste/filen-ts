import { sameDefinedName, shownDefinedName } from "../../sheet/definedNames"
import {
	SHEET_ERROR_CODES,
	SHEET_MAX_COLS,
	SHEET_MAX_EDIT_CELLS,
	SHEET_MAX_FORMULA_TEXT,
	SHEET_MAX_ROWS,
	type SheetAxis,
	type SheetHorizontalAlign,
	type SheetId,
	type SheetKind,
	type SheetRange,
	type SheetState,
	type SheetUnderline,
	type SheetVerticalAlign
} from "../../sheet/protocol"
import { functionSupport } from "../../sheet/functions/catalogue"
import { columnIndex, columnName } from "../../sheet/refs/cellRef"
import { definedNameAt, formulaTranslator, sheetNameNeedsQuotes, singleReference } from "../../sheet/refs/formulaRefs"
import { DEFAULT_DIGIT_PX, MAX_RESIZE_TARGETS, clampSize } from "../../sheet/sizes/sizes"
import type { MacroBridgeClient, MacroCellView } from "../bridge/client"
import { sanitizeDisplay } from "../display"
import {
	MACRO_CELL,
	type MacroAxisSpan,
	type MacroCellStyle,
	type MacroFormatPatch,
	type MacroNameInfo,
	type MacroRunInit,
	type MacroSheetCommand,
	type MacroShapeInfo,
	type MacroSheetInfo,
	type MacroSheetQuery
} from "../bridge/protocol"
import type { MacroConstValue, MacroModuleCode, MacroRefusalKind } from "../lang/bytecode"
import { bindArgs, longArg, numberArg, required, textArg, type MacroArgs } from "../lang/builtins/convert"
import { parseNumericText } from "../lang/coerce"
import { notSupported, raise, terminate } from "../lang/errors"
import { objectCost, stringCost } from "../lang/ledger"
import { formulaRefusals } from "../lang/resolve"
import {
	booleanValue,
	detachText,
	EMPTY,
	errorValue,
	FALSE,
	type MacroArgNames,
	type MacroArray,
	type MacroEnumerator,
	type MacroNativeContext,
	type MacroNativeResult,
	type MacroObjectValue,
	type MacroValue,
	MISSING,
	NOTHING,
	NULL,
	numberValue,
	stringValue
} from "../lang/variant"
import type { MacroNative } from "../lang/vm"
import { MACRO_BRIDGE_LIMITS, MACRO_HEAP_LIMITS } from "../limits"
import {
	booleanArg,
	colorArg,
	columnWidthChars,
	columnWidthPixels,
	createMacroCommonNatives,
	HOST_REFUSAL_ERROR,
	hostError,
	hostProtocolError,
	inputBoxAnswer,
	MACRO_APPLICATION_VERSION,
	MACRO_NO_CALLER,
	MACRO_OPERATING_SYSTEM,
	MacroHostObject,
	MAX_COLUMN_WIDTH_CHARS,
	MAX_ROW_HEIGHT_POINTS,
	noArgs,
	replyText,
	rgbToBgr,
	rowHeightPixels,
	rowHeightPoints
} from "./common"
import { EXCEL_PALETTE, MACRO_EXCEL_INTRINSICS, XL } from "./constants"

// The Excel object model, in the sandbox. Application, Workbook, Worksheets, Worksheet,
// Range (with Font, Interior and Areas) and WorksheetFunction do their own range arithmetic, address parsing, defaults
// and constants; every document read or change is one primitive bridge call (bridge/protocol.ts) through the client,
// which batches writes and caches reads. A proxy holds only a sheet id and positions.
//
// - Positions are 0-based inside, 1-based in VBA. A Range is a sheet and its areas (a Union has several) and the unit
//   Count, Item and For Each walk: cells, rows or columns.
// - Value writes go through the client's typed buffer: a number, Boolean, date or error is written as is, a String as
//   an entry in the file's en-US syntax (a number, a date, or a formula when it starts with "="; the page checks every
//   formula with writtenFormulaProblem, so HYPERLINK, INDIRECT and other workbooks are refused there, error 1004).
//   A formula written to many cells moves its relative references cell by cell, as Excel fills it.
// - The sheet list is read once per run and kept up to date by the sandbox's own sheet.add and sheet.rename, since
//   nothing else changes it while a macro runs; a Worksheet is reached only through it (ActiveSheet, Worksheets),
//   so the positions Worksheets.Add needs are known without a second call.
// - Colours are BGR in VBA and RGB on the bridge (common.ts). Row heights are points and column widths characters,
//   sent as the pixels of axis.resize. The width of a character is the workbook's own, which the page sends in the init.
// - Each sheet keeps its selection and active cell while the run moves between sheets; a sheet the run has not selected
//   on starts at what the grid shows there.
// - Insert puts in the copied rows while a copy is pending (Copy without Destination, until CutCopyMode = False or an
//   edit of cells ends it), as Excel's Insert Copied Cells: of filtered rows, the visible ones. The run's clip outlives
//   the pending copy: PasteSpecial after an edit still pastes it.
// - Code in a worksheet's document module: `Me` and the unqualified Range, Cells, Rows, Columns and Evaluate are that
//   sheet, found by the codeName the page sends in the sheet list (SheetModule); without it they are "Not supported
//   in Filen", never the active sheet. The workbook's module (the init's workbookCodeName) is the Workbook.
// - Formulas of Evaluate and WorksheetFunction that writtenFormulaProblem refuses are refused here first and counted
//   for the post-run notice; their referenced-cell cost is the page's to measure (ExcelHost.preview).
//
// Documented deviations (each raises "Not supported in Filen" rather than doing something else):
// - Range.Cut, FormulaR1C1, hiding a row or column through a zero size, Insert and Delete of part of a row or column,
//   Insert while a copy is pending that is not of whole rows, or of more cells than one paste writes (so no whole
//   columns), Sort of a single cell or with Header:=xlGuess, Find by columns or in comments, changing Shapes or Names,
//   Worksheet.Delete/Move/Copy,
//   Application.Run of a procedure outside a standard module (Application.Run of another document is refused),
//   Application.InputBox types other than sums of 1, 2, 4 and 8 (a formula, an error value, an array).
// - WorksheetFunction over ranges of more than one sheet; an array result gives its first value.
// - UsedRange is the data region around A1. Application.InputBox answers that do not fit the type (for Type 8, a
//   defined name or a reference that is not an A1 range of a worksheet) are error 13 instead of a new prompt.
//   Workbook.Name is "" when the page does not send the file's name.

type Area = SheetRange

type Unit = "cells" | "rows" | "columns"

const LAST_ROW = SHEET_MAX_ROWS - 1
const LAST_COL = SHEET_MAX_COLS - 1

// Excel's longest Range address and Evaluate text.
const ADDRESS_CHARS = 255
const EVALUATE_CHARS = 255
// Areas one Range may have (Union in a loop): far above real use, and every operation over them is linear.
const MAX_AREAS = 2048
// Sheets whose selection is held, outside the heap ledger: another one's is asked of the grid, which holds them all.
const MAX_HELD_SELECTIONS = 64
// Sheets a sheet.list reply may hold.
const MAX_SHEETS = 65_536
// The longest number format code Excel accepts, and a font name.
const NUMBER_FORMAT_CHARS = 255
const FONT_NAME_CHARS = 255
// Excel's largest font size.
const MAX_FONT_SIZE = 409
// Union and Intersect take at most 30 ranges.
const MAX_RANGE_ARGS = 30
// Application.InputBox types: 1 a number, 2 text, 4 a Boolean, 8 a Range.
const INPUTBOX_TYPES = 15
// A function name of WorksheetFunction.
const FUNCTION_NAME_CHARS = 64
// Excel's longest sheet name and Find text.
const SHEET_NAME_CHARS = 31
const FIND_CHARS = 255
// A file name (Workbook.Name) and a codeName the page sends; longer ones are ignored.
const FILE_NAME_CHARS = 255
const CODE_NAME_CHARS = 255
// Shapes of a sheet and defined names of a workbook a reply may list.
const MAX_SHAPES = 65_536
const MAX_NAMES = 65_536
// Application.Run's Macro and Arg1 … Arg30.
const RUN_PARAMS: readonly string[] = ["macro", ...Array.from({ length: 30 }, (_, i) => `arg${i + 1}`)]

const BUDGET_MESSAGE = "This macro was stopped: it asked the document for too much"

const SHEET_KINDS: ReadonlySet<string> = new Set<SheetKind>(["worksheet", "chartsheet", "dialogsheet", "macrosheet"])
const SHEET_STATES: ReadonlySet<string> = new Set<SheetState>(["visible", "hidden", "veryHidden"])

// Formula error texts and their CVErr codes.
const ERROR_CODES = SHEET_ERROR_CODES

// The texts of the errors a formula can hold as constants (#NULL! … #N/A).
const ERROR_TEXTS: ReadonlyMap<number, string> = new Map(
	[...ERROR_CODES].filter(([, code]) => code <= XL.errNA).map(([text, code]) => [code, text])
)

const HORIZONTAL: ReadonlyMap<SheetHorizontalAlign, number> = new Map<SheetHorizontalAlign, number>([
	["left", XL.left],
	["center", XL.center],
	["right", XL.right],
	["fill", XL.fill],
	["justify", XL.justify],
	["centerContinuous", XL.centerAcrossSelection],
	["distributed", XL.distributed]
])

const VERTICAL: ReadonlyMap<SheetVerticalAlign, number> = new Map<SheetVerticalAlign, number>([
	["top", XL.top],
	["center", XL.center],
	["bottom", XL.bottom],
	["justify", XL.justify],
	["distributed", XL.distributed]
])

const UNDERLINE: ReadonlyMap<SheetUnderline, number> = new Map<SheetUnderline, number>([
	["single", XL.underlineSingle],
	["double", XL.underlineDouble],
	["singleAccounting", XL.underlineSingleAccounting],
	["doubleAccounting", XL.underlineDoubleAccounting]
])

function reverse<K, V>(map: ReadonlyMap<K, V>): ReadonlyMap<V, K> {
	return new Map([...map].map(([key, value]) => [value, key]))
}

const HORIZONTAL_OF: ReadonlyMap<number, SheetHorizontalAlign> = reverse(HORIZONTAL)
const VERTICAL_OF: ReadonlyMap<number, SheetVerticalAlign> = reverse(VERTICAL)
const UNDERLINE_OF: ReadonlyMap<number, SheetUnderline> = reverse(UNDERLINE)

const DIRECTIONS: ReadonlyMap<number, "up" | "down" | "left" | "right"> = new Map<number, "up" | "down" | "left" | "right">([
	[XL.up, "up"],
	[XL.down, "down"],
	[XL.toLeft, "left"],
	[XL.toRight, "right"]
])

// ---------------------------------------------------------------------------------------------------------------
// Areas and addresses

function areaRows(area: Area): number {
	return area.endRow - area.startRow + 1
}

function areaCols(area: Area): number {
	return area.endCol - area.startCol + 1
}

function areaCells(area: Area): number {
	return areaRows(area) * areaCols(area)
}

function cellsOf(areas: readonly Area[]): number {
	let total = 0

	for (const area of areas) {
		total += areaCells(area)
	}

	return total
}

function wholeRows(area: Area): boolean {
	return area.startCol === 0 && area.endCol === LAST_COL
}

function wholeCols(area: Area): boolean {
	return area.startRow === 0 && area.endRow === LAST_ROW
}

function inSheet(row: number, col: number): boolean {
	return Number.isInteger(row) && Number.isInteger(col) && row >= 0 && row <= LAST_ROW && col >= 0 && col <= LAST_COL
}

function validArea(area: Area): boolean {
	return (
		inSheet(area.startRow, area.startCol) &&
		inSheet(area.endRow, area.endCol) &&
		area.startRow <= area.endRow &&
		area.startCol <= area.endCol
	)
}

// An area from two corners in any order; 1004 when either is off the sheet.
function areaOf(row0: number, col0: number, row1: number, col1: number): Area {
	if (!inSheet(row0, col0) || !inSheet(row1, col1)) {
		return hostError("Range outside the sheet")
	}

	return {
		startRow: Math.min(row0, row1),
		startCol: Math.min(col0, col1),
		endRow: Math.max(row0, row1),
		endCol: Math.max(col0, col1)
	}
}

function cellArea(row: number, col: number): Area {
	return areaOf(row, col, row, col)
}

const WHOLE_SHEET: Area = Object.freeze({ startRow: 0, startCol: 0, endRow: LAST_ROW, endCol: LAST_COL })

function holds(area: Area, row: number, col: number): boolean {
	return row >= area.startRow && row <= area.endRow && col >= area.startCol && col <= area.endCol
}

// The one area two areas make when they touch along a whole side; undefined when they overlap or are apart.
function joined(a: Area, b: Area): Area | undefined {
	const rows = a.startRow === b.startRow && a.endRow === b.endRow && (b.startCol === a.endCol + 1 || a.startCol === b.endCol + 1)
	const cols = a.startCol === b.startCol && a.endCol === b.endCol && (b.startRow === a.endRow + 1 || a.startRow === b.endRow + 1)

	return rows || cols
		? {
				startRow: Math.min(a.startRow, b.startRow),
				startCol: Math.min(a.startCol, b.startCol),
				endRow: Math.max(a.endRow, b.endRow),
				endCol: Math.max(a.endCol, b.endCol)
			}
		: undefined
}

// Areas with each one joined to those before it as long as they touch, as Excel's Union does.
function joinAreas(areas: readonly Area[]): Area[] {
	const out: Area[] = []

	for (const area of areas) {
		let next = area

		for (let last = out.at(-1); last !== undefined; last = out.at(-1)) {
			const both = joined(last, next)

			if (both === undefined) {
				break
			}

			out.pop()
			next = both
		}

		out.push(next)
	}

	return out
}

function intersect(a: Area, b: Area): Area | undefined {
	const startRow = Math.max(a.startRow, b.startRow)
	const startCol = Math.max(a.startCol, b.startCol)
	const endRow = Math.min(a.endRow, b.endRow)
	const endCol = Math.min(a.endCol, b.endCol)

	return startRow <= endRow && startCol <= endCol ? { startRow, startCol, endRow, endCol } : undefined
}

// The spans an axis operation names: each area's rows (or columns), sorted and merged.
function spansOf(areas: readonly Area[], axis: SheetAxis): MacroAxisSpan[] {
	const pairs = areas
		.map((area): readonly [number, number] => (axis === "rows" ? [area.startRow, area.endRow] : [area.startCol, area.endCol]))
		.sort((a, b) => a[0] - b[0])
	const spans: MacroAxisSpan[] = []
	let start = -1
	let end = -1

	for (const [from, to] of pairs) {
		if (start >= 0 && from <= end + 1) {
			end = Math.max(end, to)
			continue
		}

		if (start >= 0) {
			spans.push({ at: start, count: end - start + 1 })
		}

		start = from
		end = to
	}

	if (start >= 0) {
		spans.push({ at: start, count: end - start + 1 })
	}

	return spans
}

function a1Cell(row: number, col: number, rowAbs: boolean, colAbs: boolean): string {
	return `${colAbs ? "$" : ""}${columnName(col)}${rowAbs ? "$" : ""}${row + 1}`
}

function a1Address(area: Area, rowAbs: boolean, colAbs: boolean): string {
	const c = colAbs ? "$" : ""
	const r = rowAbs ? "$" : ""

	if (wholeCols(area)) {
		return `${c}${columnName(area.startCol)}:${c}${columnName(area.endCol)}`
	}

	if (wholeRows(area)) {
		return `${r}${area.startRow + 1}:${r}${area.endRow + 1}`
	}

	const start = a1Cell(area.startRow, area.startCol, rowAbs, colAbs)

	return areaCells(area) === 1 ? start : `${start}:${a1Cell(area.endRow, area.endCol, rowAbs, colAbs)}`
}

function r1c1Part(axis: "R" | "C", index: number, absolute: boolean, origin: number): string {
	if (absolute) {
		return `${axis}${index + 1}`
	}

	const offset = index - origin

	return offset === 0 ? axis : `${axis}[${offset}]`
}

function r1c1Address(area: Area, rowAbs: boolean, colAbs: boolean, originRow: number, originCol: number): string {
	const row = (index: number): string => r1c1Part("R", index, rowAbs, originRow)
	const col = (index: number): string => r1c1Part("C", index, colAbs, originCol)

	if (wholeCols(area)) {
		return area.startCol === area.endCol ? col(area.startCol) : `${col(area.startCol)}:${col(area.endCol)}`
	}

	if (wholeRows(area)) {
		return area.startRow === area.endRow ? row(area.startRow) : `${row(area.startRow)}:${row(area.endRow)}`
	}

	const start = `${row(area.startRow)}${col(area.startCol)}`

	return areaCells(area) === 1 ? start : `${start}:${row(area.endRow)}${col(area.endCol)}`
}

// The parts of a multi-area address, split at commas outside quoted sheet names.
function splitAreas(text: string): string[] {
	const parts: string[] = []
	let quoted = false
	let start = 0

	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i)

		if (code === 0x27) {
			quoted = !quoted
		} else if (code === 0x2c && !quoted) {
			parts.push(text.slice(start, i))
			start = i + 1
		}
	}

	parts.push(text.slice(start))

	return parts
}

interface Reference {
	// The sheet the address names, or null.
	readonly sheet: string | null
	readonly areas: Area[]
}

// An A1 address ("A1", "$A$1:B2", "A:C", "3:5", "A1:B2,D4", "'My sheet'!A1") as areas, or undefined for anything else
// (a name, another workbook, a 3D reference, areas on different sheets). At most ADDRESS_CHARS characters, read once.
function parseReference(ctx: MacroNativeContext, text: string): Reference | undefined {
	if (text.length === 0 || text.length > ADDRESS_CHARS) {
		return undefined
	}

	ctx.chargeSteps(text.length)

	let sheet: string | null | undefined
	const areas: Area[] = []

	for (const part of splitAreas(text)) {
		const ref = singleReference(part)
		const area = ref?.area

		if (ref === null || ref === undefined || area === null || area === undefined || ref.external || ref.lastSheet !== null) {
			return undefined
		}

		if (sheet !== undefined && !sameName(sheet, ref.sheet)) {
			return undefined
		}

		sheet = ref.sheet

		const next: Area =
			area.kind === "cols"
				? {
						startRow: 0,
						endRow: LAST_ROW,
						startCol: Math.min(area.startCol, area.endCol),
						endCol: Math.max(area.startCol, area.endCol)
					}
				: area.kind === "rows"
					? {
							startRow: Math.min(area.startRow, area.endRow),
							endRow: Math.max(area.startRow, area.endRow),
							startCol: 0,
							endCol: LAST_COL
						}
					: {
							startRow: Math.min(area.startRow, area.endRow),
							endRow: Math.max(area.startRow, area.endRow),
							startCol: Math.min(area.startCol, area.endCol),
							endCol: Math.max(area.startCol, area.endCol)
						}

		if (!validArea(next)) {
			return undefined
		}

		areas.push(next)
	}

	return sheet === undefined ? undefined : { sheet, areas }
}

function sameName(a: string | null, b: string | null): boolean {
	return a === b || (a !== null && b !== null && a.toUpperCase() === b.toUpperCase())
}

// Column letters ("A" … "XFD") as a 0-based index, or undefined for any other text.
function lettersIndex(text: string): number | undefined {
	if (text.length === 0 || text.length > 3) {
		return undefined
	}

	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i) | 0x20

		if (code < 0x61 || code > 0x7a) {
			return undefined
		}
	}

	const index = columnIndex(text)

	return index <= LAST_COL ? index : undefined
}

// A 1-based row or column index argument; a column may be given as letters ("B").
function indexArg(ctx: MacroNativeContext, value: MacroValue, column: boolean): number {
	if (column && value.type === "string") {
		const letters = lettersIndex(value.value)

		if (letters !== undefined) {
			return letters + 1
		}
	}

	return longArg(ctx, value)
}

// ---------------------------------------------------------------------------------------------------------------
// Cell values

// A cell as Range.Value (dates as Date) or Value2 (dates as Double) reads it.
function cellValue(view: MacroCellView, row: number, col: number, value2: boolean): MacroValue {
	switch (view.kind(row, col)) {
		case MACRO_CELL.NUMBER:
			return numberValue(view.number(row, col), "double")
		case MACRO_CELL.STRING:
			return stringValue(view.text(row, col))
		case MACRO_CELL.BOOLEAN:
			return booleanValue(view.number(row, col) !== 0)
		case MACRO_CELL.ERROR:
			return errorValue(view.number(row, col))
		case MACRO_CELL.DATE:
			return value2 ? numberValue(view.number(row, col), "double") : { type: "date", value: view.number(row, col) }
		default:
			return EMPTY
	}
}

// The value at (row, col) of what is written to a range: the value itself, or an element of an array (a 1-D array
// fills every row the same; cells past the array's end get #N/A, as in Excel).
function writtenElement(value: MacroValue, row: number, col: number): MacroValue {
	if (value.type !== "array") {
		return value
	}

	const dims = value.dims
	let position: number

	if (dims.length === 1) {
		const [lower, upper] = dims[0]!

		position = col <= upper - lower ? col : -1
	} else if (dims.length === 2) {
		const [lower0, upper0] = dims[0]!
		const [lower1, upper1] = dims[1]!
		const rows = upper0 - lower0 + 1

		position = row < rows && col <= upper1 - lower1 ? row + col * rows : -1
	} else {
		return raise(13)
	}

	if (position < 0) {
		return errorValue(XL.errNA)
	}

	const element = value.data[position]

	if (element === undefined || element.type === "ref" || element.type === "enumerator") {
		return terminate("internal", "Invalid array element")
	}

	return element
}

// A formula's result from formulaPreview as a value; an error as CVErr.
function previewValue(value: unknown, error: boolean): MacroValue {
	if (error) {
		return errorValue(typeof value === "string" ? (ERROR_CODES.get(value) ?? XL.errValue) : XL.errValue)
	}

	switch (typeof value) {
		case "number":
			return Number.isFinite(value) ? numberValue(value, "double") : hostProtocolError("Invalid formula result")
		case "boolean":
			return booleanValue(value)
		case "string":
			return replyText(value)
		default:
			return value === null ? EMPTY : hostProtocolError("Invalid formula result")
	}
}

function isPreviewResult(
	result: unknown
): result is { readonly value: number | string | boolean | null; readonly error: boolean } | { readonly refused: string } {
	if (typeof result !== "object" || result === null) {
		return false
	}

	const shape = result as { value?: unknown; error?: unknown; refused?: unknown }

	return typeof shape.refused === "string" || typeof shape.error === "boolean"
}

// A number as formula text, in the file's en-US syntax.
function numberLiteral(value: number): string {
	return String(value).toUpperCase()
}

function stringLiteral(text: string): string {
	return `"${text.replaceAll('"', '""')}"`
}

// Application.Run's workbook part: 'Book.xlsm' without its quotes ('' inside stands for ').
function unquoteBook(text: string): string {
	return text.length >= 2 && text.startsWith("'") && text.endsWith("'") ? text.slice(1, -1).replaceAll("''", "'") : text
}

// Attacker text shown in an error message (Err.Description): its first MAX_MESSAGE_NAME characters, not ending inside a
// surrogate pair, detached from the string it was cut from.
const MAX_MESSAGE_NAME = 255

function messageName(text: string): string {
	if (text.length <= MAX_MESSAGE_NAME) {
		return text
	}

	const last = text.charCodeAt(MAX_MESSAGE_NAME - 1)

	return detachText(text.slice(0, MAX_MESSAGE_NAME - (last >= 0xd800 && last <= 0xdbff ? 1 : 0)))
}

// A file name without its extension (Workbooks("Book") is Book.xlsm).
function baseName(name: string): string {
	const dot = name.lastIndexOf(".")

	return dot > 0 ? name.slice(0, dot) : name
}

// A name the page sent in a run's init: kept when it is a non-empty string within max characters.
function pageName(value: unknown, max: number): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined
}

// A sheet's name as a reference prefix: quoted when it needs it.
function quotedSheet(name: string): string {
	return sheetNameNeedsQuotes(name) ? `'${name.replaceAll("'", "''")}'` : name
}

// Ledger bytes of a snapshot list of count entries holding chars characters of text in all.
function listBytes<T>(count: number, list: readonly T[], chars: (item: T) => number): number {
	let bytes = objectCost(count)

	for (const item of list) {
		bytes += stringCost(chars(item))
	}

	return bytes
}

interface NameEntry {
	// As Excel shows it: "Sheet1!Print_Area" for a name local to a sheet.
	readonly name: string
	// The file's own name, without the sheet: "_xlnm.Print_Area".
	readonly fileName: string
	readonly refersTo: string
	readonly visible: boolean
}

function nameChars(entry: NameEntry): number {
	return entry.name.length + entry.fileName.length + entry.refersTo.length
}

function validShapes(result: unknown): readonly MacroShapeInfo[] {
	const list = (result as { shapes?: unknown } | null)?.shapes

	if (!Array.isArray(list) || list.length > MAX_SHAPES) {
		return hostProtocolError("Invalid shape list")
	}

	return (list as readonly unknown[]).map(item => {
		const info = item as Partial<Record<keyof MacroShapeInfo, unknown>> | null

		if (
			info === null ||
			typeof info !== "object" ||
			typeof info.name !== "string" ||
			info.name.length > MACRO_HEAP_LIMITS.stringChars ||
			typeof info.onAction !== "string" ||
			info.onAction.length > MACRO_HEAP_LIMITS.stringChars
		) {
			return hostProtocolError("Invalid shape list")
		}

		return { name: info.name, onAction: info.onAction }
	})
}

function validNames(result: unknown): readonly MacroNameInfo[] {
	const list = (result as { names?: unknown } | null)?.names

	if (!Array.isArray(list) || list.length > MAX_NAMES) {
		return hostProtocolError("Invalid name list")
	}

	return (list as readonly unknown[]).map(item => {
		const info = item as Partial<Record<keyof MacroNameInfo, unknown>> | null

		if (
			info === null ||
			typeof info !== "object" ||
			typeof info.name !== "string" ||
			info.name.length === 0 ||
			info.name.length > FILE_NAME_CHARS ||
			typeof info.refersTo !== "string" ||
			info.refersTo.length > SHEET_MAX_FORMULA_TEXT ||
			typeof info.visible !== "boolean" ||
			(info.sheet !== undefined && (typeof info.sheet !== "number" || !Number.isInteger(info.sheet) || info.sheet < 0))
		) {
			return hostProtocolError("Invalid name list")
		}

		return typeof info.sheet === "number"
			? { name: info.name, refersTo: info.refersTo, visible: info.visible, sheet: info.sheet }
			: { name: info.name, refersTo: info.refersTo, visible: info.visible }
	})
}

// ---------------------------------------------------------------------------------------------------------------
// The host's state

interface SheetEntry {
	readonly id: SheetId
	// undefined: a sheet this run added without a name (the page chose one).
	name: string | undefined
	readonly kind: SheetKind
	readonly state: SheetState
	// The name of the sheet's document module; undefined when the file has none or the page did not send it.
	readonly codeName: string | undefined
}

interface FindSpec {
	readonly sheet: SheetId
	readonly within: readonly Area[] | undefined
	readonly text: string
	readonly matchCase: boolean
	readonly wholeCell: boolean
	readonly lookIn: "values" | "formulas"
	// The last match, where FindNext starts by default.
	at: { readonly row: number; readonly col: number }
}

// What is selected on a sheet: its areas (at least one) and the active cell in them.
interface SheetSelection {
	readonly areas: readonly Area[]
	readonly row: number
	readonly col: number
}

// The selection of a sheet as the grid shows it (the reply to a ui.select without ranges); A1 when it does not say.
function shownSelection(result: unknown): SheetSelection {
	const shown = result as { ranges?: unknown; active?: unknown } | null
	const areas = Array.isArray(shown?.ranges) ? shown.ranges.slice(0, MAX_AREAS).map(regionArea) : []
	const first = areas[0]

	if (first === undefined) {
		return { areas: [cellArea(0, 0)], row: 0, col: 0 }
	}

	return shown?.active === undefined ? { areas, row: first.startRow, col: first.startCol } : { areas, ...cellResult(shown.active) }
}

function validSheetList(result: unknown): readonly SheetEntry[] {
	const list = (result as { sheets?: unknown } | null)?.sheets

	if (!Array.isArray(list) || list.length > MAX_SHEETS) {
		return hostProtocolError("Invalid sheet list")
	}

	return (list as readonly unknown[]).map(item => {
		const info = item as Partial<Record<keyof MacroSheetInfo, unknown>> | null

		if (
			info === null ||
			typeof info !== "object" ||
			typeof info.id !== "number" ||
			!Number.isInteger(info.id) ||
			info.id < 0 ||
			typeof info.name !== "string" ||
			typeof info.kind !== "string" ||
			!SHEET_KINDS.has(info.kind) ||
			typeof info.state !== "string" ||
			!SHEET_STATES.has(info.state) ||
			(info.codeName !== undefined && (typeof info.codeName !== "string" || info.codeName.length > CODE_NAME_CHARS))
		) {
			return hostProtocolError("Invalid sheet list")
		}

		return {
			id: info.id,
			name: info.name,
			kind: info.kind as SheetKind,
			state: info.state as SheetState,
			codeName: typeof info.codeName === "string" && info.codeName.length > 0 ? info.codeName : undefined
		}
	})
}

class ExcelHost {
	readonly client: MacroBridgeClient
	readonly application: Application
	readonly workbook: Workbook
	readonly workbooks: Workbooks
	readonly worksheetFunction: WorksheetFunction
	// One Worksheet per sheet id, so `ws Is ActiveSheet` holds as in Excel.
	private readonly worksheetObjects = new Map<SheetId, Worksheet>()
	// What a worksheet's document module stands for, by module index (at most one per module of the project).
	private readonly sheetModules = new Map<number, SheetModule>()

	// Run state: what the page sent in the run's init, then what the macro changed.
	active: SheetId | undefined
	selection: { readonly sheet: SheetId; readonly areas: readonly Area[] } | undefined
	activeCell: { readonly sheet: SheetId; readonly row: number; readonly col: number } | undefined
	caller: string | undefined
	workbookName: string | undefined
	workbookCodeName: string | undefined
	sheets: SheetEntry[] | undefined
	clip: number | undefined
	// The cells of the pending copy, which Insert puts in, and the rows it holds of them; clip outlives it.
	copied: { readonly sheet: SheetId; readonly area: Area; readonly rows: number } | undefined
	// The pixels of the workbook's widest digit, which ColumnWidth counts in.
	digitPx = DEFAULT_DIGIT_PX
	lastFind: FindSpec | undefined
	statusBar: string | undefined
	// The selection of each sheet the run was on, the last MAX_HELD_SELECTIONS of them.
	private readonly selections = new Map<SheetId, SheetSelection>()
	readonly flags = { screenUpdating: true, enableEvents: true, displayAlerts: true, interactive: true, displayStatusBar: true }
	calculation: number = -4105

	constructor(client: MacroBridgeClient) {
		this.client = client
		this.application = new Application(this)
		this.workbook = new Workbook(this)
		this.workbooks = new Workbooks(this)
		this.worksheetFunction = new WorksheetFunction(this)
	}

	beginRun(init: MacroRunInit): void {
		const sheet = init.host === "sheet" ? init.sheet : undefined

		this.active = sheet?.active
		this.digitPx = sheet?.digitPx ?? DEFAULT_DIGIT_PX
		this.selections.clear()
		this.selection = undefined
		this.activeCell = undefined

		if (sheet !== undefined) {
			const areas = sheet.selection.filter(validArea).slice(0, MAX_AREAS)
			const { row, col } = sheet.activeCell

			this.selection = { sheet: sheet.active, areas }

			if (inSheet(row, col)) {
				this.activeCell = { sheet: sheet.active, row, col }

				if (areas.length > 0) {
					this.selections.set(sheet.active, { areas, row, col })
				}
			}
		}

		this.caller = init.caller
		this.workbookName = pageName(init.workbookName, FILE_NAME_CHARS)
		this.workbookCodeName = pageName(init.workbookCodeName, CODE_NAME_CHARS)
		this.sheets = undefined
		this.clip = undefined
		this.copied = undefined
		this.lastFind = undefined
		this.statusBar = undefined
		this.flags.screenUpdating = true
		this.flags.enableEvents = true
		this.flags.displayAlerts = true
		this.flags.interactive = true
		this.flags.displayStatusBar = true
		this.calculation = -4105
	}

	// sheet becomes the active one, with selection on it.
	setSelection(sheet: SheetId, selection: SheetSelection): void {
		this.active = sheet
		this.selections.delete(sheet)
		this.selections.set(sheet, selection)

		for (const oldest of this.selections.keys()) {
			if (this.selections.size <= MAX_HELD_SELECTIONS) {
				break
			}

			this.selections.delete(oldest)
		}

		this.selection = { sheet, areas: selection.areas }
		this.activeCell = { sheet, row: selection.row, col: selection.col }
	}

	// Shows sheet with selection on it, or as it was last selected in the run. A sheet the run has not selected on is
	// asked for without ranges: the grid shows it as the user left it and answers that.
	select(ctx: MacroNativeContext, sheet: SheetId, selection = this.selections.get(sheet)): MacroNativeResult {
		const areas = selection?.areas ?? []
		const first = areas[0]
		// The grid takes the first area's first cell as the active one unless it is told another.
		const active =
			selection === undefined || (first?.startRow === selection.row && first.startCol === selection.col)
				? {}
				: { active: { row: selection.row, col: selection.col } }

		return this.client.call(ctx, { op: "ui.select", sheet, ranges: areas, ...active }, result => {
			this.setSelection(sheet, selection ?? shownSelection(result))

			return EMPTY
		})
	}

	requireActive(): SheetId {
		return this.active ?? hostError("No active sheet")
	}

	// fn over the sheet list: at once when it is known (with every name, when names), else after one sheet.list.
	withSheets(ctx: MacroNativeContext, names: boolean, fn: (sheets: readonly SheetEntry[]) => MacroNativeResult): MacroNativeResult {
		const known = this.sheets

		if (known !== undefined && (!names || known.every(entry => entry.name !== undefined))) {
			return fn(known)
		}

		return this.client.call(ctx, { op: "sheet.list" }, result => {
			const sheets = [...validSheetList(result)]

			this.sheets = sheets

			return fn(sheets)
		})
	}

	// Whether module is the workbook's document module (ThisWorkbook), known by the codeName the page sent.
	isWorkbookModule(module: MacroModuleCode): boolean {
		return this.workbookCodeName !== undefined && sameName(module.name, this.workbookCodeName)
	}

	// What a document module's instance stands for (Me): the Workbook for the workbook's module, else the worksheet
	// whose codeName is the module's name, found when a member is used.
	documentObject(module: MacroModuleCode): ExcelObject {
		if (this.isWorkbookModule(module)) {
			return this.workbook
		}

		let proxy = this.sheetModules.get(module.index)

		if (proxy === undefined) {
			proxy = new SheetModule(this, module.name)
			this.sheetModules.set(module.index, proxy)
		}

		return proxy
	}

	position(id: SheetId): number {
		return this.sheets?.findIndex(entry => entry.id === id) ?? -1
	}

	worksheet(ctx: MacroNativeContext, id: SheetId): Worksheet {
		let sheet = this.worksheetObjects.get(id)

		if (sheet === undefined) {
			ctx.ledger.charge(objectCost(0))
			sheet = new Worksheet(this, id)
			this.worksheetObjects.set(id, sheet)
		}

		return sheet
	}

	range(ctx: MacroNativeContext, sheet: SheetId, areas: readonly Area[], unit: Unit = "cells"): Range {
		if (areas.length === 0) {
			return hostError("Empty range")
		}

		if (areas.length > MAX_AREAS) {
			return hostError("Too many areas")
		}

		ctx.ledger.charge(objectCost(areas.length))

		return new Range(this, sheet, areas, unit)
	}

	command(
		ctx: MacroNativeContext,
		command: MacroSheetCommand,
		done: (result: { readonly sheet?: unknown }) => MacroNativeResult = () => EMPTY
	): MacroNativeResult {
		return this.client.call(ctx, { op: "sheet.command", command }, result => {
			const reply: unknown = result

			return typeof reply === "object" && reply !== null ? done(reply) : hostProtocolError("Invalid command reply")
		})
	}

	query(ctx: MacroNativeContext, query: MacroSheetQuery, decode: (result: unknown) => MacroNativeResult): MacroNativeResult {
		return this.client.call(ctx, { op: "sheet.query", query }, result => decode(result))
	}

	// Copies area into the session's clip, whose id goes to done with the rows it holds: fewer than area has when a filter
	// hides some.
	copy(ctx: MacroNativeContext, sheet: SheetId, area: Area, done: (clip: number, rows: number) => MacroNativeResult): MacroNativeResult {
		return this.query(ctx, { type: "copy", sheet, range: area }, result => {
			const { clip, rows = areaRows(area) } = (result ?? {}) as { clip?: unknown; rows?: unknown }

			if (typeof clip === "number" && Number.isInteger(clip) && clip >= 0) {
				return typeof rows === "number" && Number.isInteger(rows) && rows >= 0 && rows <= areaRows(area)
					? done(clip, rows)
					: hostProtocolError("Invalid copy reply")
			}

			return (result as { refused?: unknown } | null)?.refused === undefined
				? hostProtocolError("Invalid copy reply")
				: hostError("The copy area is too large")
		})
	}

	// Range(Cell1, [Cell2]) on sheet (the active one when undefined): addresses, Ranges, or one of each.
	rangeOf(ctx: MacroNativeContext, sheet: SheetId | undefined, args: MacroArgs): MacroNativeResult {
		const first = required(args, 0)
		const second = args[1]
		const parts: (Range | string)[] = []

		for (const arg of second === undefined ? [first] : [first, second]) {
			if (arg.type === "object") {
				if (!(arg instanceof Range)) {
					return raise(13)
				}

				parts.push(arg)
			} else {
				parts.push(textArg(ctx, arg))
			}
		}

		const refs: { readonly sheet: string | null | SheetId; readonly areas: readonly Area[] }[] = []

		for (const part of parts) {
			if (part instanceof Range) {
				refs.push({ sheet: part.sheet, areas: part.areas })
			} else {
				const ref = parseReference(ctx, part)

				if (ref === undefined) {
					return hostError("Method 'Range' of object '_Global' failed")
				}

				refs.push(ref)
			}
		}

		const build = (id: SheetId): MacroNativeResult => {
			for (const ref of refs) {
				if (typeof ref.sheet === "number" && ref.sheet !== id) {
					return hostError("Method 'Range' of object '_Worksheet' failed")
				}
			}

			const a = refs[0]!.areas
			const b = refs[1]?.areas

			if (b === undefined) {
				return this.range(ctx, id, a)
			}

			const one = a[0]!
			const two = b[0]!

			return this.range(ctx, id, [
				areaOf(
					Math.min(one.startRow, two.startRow),
					Math.min(one.startCol, two.startCol),
					Math.max(one.endRow, two.endRow),
					Math.max(one.endCol, two.endCol)
				)
			])
		}

		let named: string | null = null
		let objectSheet: SheetId | undefined

		for (const ref of refs) {
			if (typeof ref.sheet === "number") {
				objectSheet ??= ref.sheet
			} else if (ref.sheet !== null) {
				if (named !== null && !sameName(named, ref.sheet)) {
					return hostError("Method 'Range' of object '_Global' failed")
				}

				named = ref.sheet
			}
		}

		if (named === null) {
			return build(sheet ?? objectSheet ?? this.requireActive())
		}

		const name = named

		return this.withSheets(ctx, true, sheets => {
			const found = sheets.find(entry => sameName(entry.name ?? null, name))

			if (found === undefined || (sheet !== undefined && found.id !== sheet)) {
				return hostError("Method 'Range' of object '_Global' failed")
			}

			return build(found.id)
		})
	}

	// Cells, Rows or Columns of a sheet: the whole sheet with that unit, or its Item with arguments.
	sheetPart(ctx: MacroNativeContext, sheet: SheetId, unit: Unit, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const whole = this.range(ctx, sheet, [WHOLE_SHEET], unit)

		if (args.length === 0) {
			return whole
		}

		if (unit !== "cells" && args.length === 1 && args[0]?.type === "string") {
			return this.axisRange(ctx, sheet, unit, args[0].value)
		}

		return whole.item(ctx, args, names)
	}

	// Worksheet.Shapes: a snapshot of the sheet's shapes (nothing in a run changes them), or its Item with arguments.
	shapes(ctx: MacroNativeContext, sheet: SheetId, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		return this.query(ctx, { type: "shapes", sheet }, result => {
			const list = validShapes(result)

			ctx.ledger.charge(listBytes(list.length, list, shape => shape.name.length + shape.onAction.length))

			const shapes = new Shapes(this, sheet, list)

			return args.length === 0 ? shapes : shapes.member(ctx, "", args, names)
		})
	}

	// Workbook.Names (sheet undefined: every name) or Worksheet.Names (the names local to sheet), read only: a snapshot,
	// or its Item with arguments. A name local to a sheet is shown as "Sheet1!Name", as Excel does.
	names(ctx: MacroNativeContext, sheet: SheetId | undefined, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		return this.withSheets(ctx, true, sheets =>
			this.query(ctx, { type: "names" }, result => {
				const list: NameEntry[] = []

				for (const info of validNames(result)) {
					if (sheet !== undefined && info.sheet !== sheet) {
						continue
					}

					const local = info.sheet === undefined ? undefined : sheets.find(entry => entry.id === info.sheet)?.name

					if (info.sheet !== undefined && local === undefined) {
						continue
					}

					list.push({
						name: `${local === undefined ? "" : `${quotedSheet(local)}!`}${shownDefinedName(info.name)}`,
						fileName: info.name,
						refersTo: info.refersTo,
						visible: info.visible
					})
				}

				ctx.ledger.charge(listBytes(list.length, list, nameChars))

				const collection = new Names(this, list, sheet !== undefined)

				return args.length === 0 ? collection : collection.member(ctx, "", args, names)
			})
		)
	}

	// Rows("3:5") or Columns("B:D"), Columns("B").
	private axisRange(ctx: MacroNativeContext, sheet: SheetId, unit: Unit, text: string): MacroNativeResult {
		if (unit === "columns") {
			const single = lettersIndex(text)

			if (single !== undefined) {
				return this.range(ctx, sheet, [{ startRow: 0, endRow: LAST_ROW, startCol: single, endCol: single }], "columns")
			}
		} else if (parseNumericText(text) !== undefined) {
			const row = longArg(ctx, stringValue(text)) - 1

			return this.range(ctx, sheet, [areaOf(row, 0, row, LAST_COL)], "rows")
		}

		const ref = parseReference(ctx, text)

		if (ref === undefined || ref.sheet !== null) {
			return hostError("Invalid address")
		}

		const areas = ref.areas.map(area =>
			unit === "rows"
				? { startRow: area.startRow, endRow: area.endRow, startCol: 0, endCol: LAST_COL }
				: { startRow: 0, endRow: LAST_ROW, startCol: area.startCol, endCol: area.endCol }
		)

		return this.range(ctx, sheet, areas, unit)
	}

	// Union or Intersect of Ranges, all on one sheet.
	combine(ctx: MacroNativeContext, args: readonly MacroValue[], union: boolean): MacroNativeResult {
		if (args.length < 2) {
			return raise(449)
		}

		if (args.length > MAX_RANGE_ARGS) {
			return raise(450)
		}

		const ranges = args.map(arg => (arg instanceof Range ? arg : arg.type === "nothing" ? raise(5) : raise(13)))
		const sheet = ranges[0]!.sheet

		if (ranges.some(range => range.sheet !== sheet)) {
			return hostError(
				union ? "Method 'Union' of object '_Application' failed" : "Method 'Intersect' of object '_Application' failed"
			)
		}

		if (union) {
			const areas = ranges.flatMap(range => range.areas)

			ctx.chargeSteps(areas.length)

			return this.range(ctx, sheet, joinAreas(areas))
		}

		let areas: readonly Area[] = ranges[0]!.areas

		for (const range of ranges.slice(1)) {
			ctx.chargeSteps(areas.length * range.areas.length)

			const next: Area[] = []

			for (const a of areas) {
				for (const b of range.areas) {
					const overlap = intersect(a, b)

					if (overlap !== undefined) {
						next.push(overlap)
					}
				}
			}

			if (next.length > MAX_AREAS) {
				return hostError("Too many areas")
			}

			areas = next
		}

		return areas.length === 0 ? NOTHING : this.range(ctx, sheet, areas)
	}

	// Evaluate(text) and [text]: a reference is a Range, anything else a formula calculated on sheet (Worksheet.Evaluate)
	// or the active sheet (Application.Evaluate).
	evaluate(ctx: MacroNativeContext, text: string, sheet?: SheetId): MacroNativeResult {
		const formula = text.startsWith("=") ? text.slice(1) : text

		if (formula.length === 0 || formula.length > EVALUATE_CHARS) {
			return errorValue(XL.errValue)
		}

		if (parseReference(ctx, formula) !== undefined) {
			return this.rangeOf(ctx, sheet, [stringValue(formula)])
		}

		return this.preview(
			ctx,
			sheet ?? this.requireActive(),
			`=${formula}`,
			"Evaluate",
			(value, error) => previewValue(value, error),
			() => hostError("Evaluate refused this formula")
		)
	}

	// One formulaPreview. The sandbox checks the formula's length and refuses, counted for the post-run notice
	//, a formula that calls a function writtenFormulaProblem refuses or names another workbook, before it is
	// sent; the page's refusal of a formula is counted the same way. What a formula references costs what the page
	// measures on the sheet's cells: the per-call and per-run preview caps are the page's (bridge.ts), which ends the
	// run when one is exceeded, so `SUM(A:A)` over a short column passes and Evaluate and WorksheetFunction are
	// charged alike. what names the caller for the notice. A refusal for another reason (busy) runs `refused`.
	preview(
		ctx: MacroNativeContext,
		sheet: SheetId,
		formula: string,
		what: string,
		done: (value: unknown, error: boolean) => MacroValue,
		refused: () => MacroValue
	): MacroNativeResult {
		if (formula.length > MACRO_BRIDGE_LIMITS.previewFormulaChars) {
			return terminate("hostBudget", BUDGET_MESSAGE)
		}

		ctx.chargeSteps(formula.length)

		let refusal: { readonly kind: MacroRefusalKind; readonly name: string } | undefined

		formulaRefusals(formula, (kind, name) => {
			refusal ??= { kind, name }
		})

		if (refusal !== undefined) {
			return ctx.refuse(refusal.kind, `${what} ${refusal.name}`, HOST_REFUSAL_ERROR)
		}

		return this.query(ctx, { type: "formulaPreview", sheet, formula }, result => {
			if (!isPreviewResult(result)) {
				return hostProtocolError("Invalid formula result")
			}

			if ("refused" in result) {
				return result.refused === "formula" ? ctx.refuse("links", what, HOST_REFUSAL_ERROR) : refused()
			}

			return done(result.value, result.error)
		})
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Proxies

abstract class ExcelObject extends MacroHostObject {
	protected readonly library = "excel"
	protected readonly host: ExcelHost

	constructor(host: ExcelHost) {
		super()
		this.host = host
	}
}

// The properties a Let of which writes the cells of the Range they return (`ws.Cells(1, 1) = 5`).
const SHEET_RANGES: ReadonlySet<string> = new Set(["range", "cells", "rows", "columns", "usedrange"])
const APPLICATION_RANGES: ReadonlySet<string> = new Set(["range", "cells", "rows", "columns", "activecell", "selection"])
const RANGE_RANGES: ReadonlySet<string> = new Set([
	"cells",
	"rows",
	"columns",
	"item",
	"offset",
	"resize",
	"end",
	"entirerow",
	"entirecolumn",
	"currentregion",
	"areas"
])
const AREAS_RANGES: ReadonlySet<string> = new Set(["", "item"])

// Application: also what the global names (Range, Cells, ActiveSheet …) reach.
class Application extends ExcelObject {
	readonly className = "Application"

	protected override returnsRange(name: string): boolean {
		return APPLICATION_RANGES.has(name)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "application":
			case "parent":
				noArgs(args)

				return this
			case "activeworkbook":
			case "thisworkbook":
				noArgs(args)

				return host.workbook
			case "workbooks":
				return args.length === 0 ? host.workbooks : host.workbooks.member(ctx, "", args, names)
			case "worksheets":
			case "sheets":
				return host.workbook.member(ctx, name, args, names)
			case "activesheet": {
				noArgs(args)

				const active = host.requireActive()

				return host.withSheets(ctx, false, () => host.worksheet(ctx, active))
			}
			case "activecell": {
				noArgs(args)

				const cell = host.activeCell ?? hostError("No active cell")

				return host.range(ctx, cell.sheet, [cellArea(cell.row, cell.col)])
			}
			case "selection": {
				noArgs(args)

				const selection = host.selection

				if (selection === undefined || selection.areas.length === 0) {
					return NOTHING
				}

				return host.range(ctx, selection.sheet, selection.areas)
			}
			case "range":
				return host.rangeOf(ctx, undefined, bindArgs(args, names, ["cell1", "cell2"]))
			case "cells":
				return host.sheetPart(ctx, host.requireActive(), "cells", args, names)
			case "rows":
				return host.sheetPart(ctx, host.requireActive(), "rows", args, names)
			case "columns":
				return host.sheetPart(ctx, host.requireActive(), "columns", args, names)
			case "union":
				return host.combine(ctx, args, true)
			case "intersect":
				return host.combine(ctx, args, false)
			case "worksheetfunction":
				noArgs(args)

				return host.worksheetFunction
			case "evaluate":
				return host.evaluate(ctx, textArg(ctx, required(bindArgs(args, names, ["name"]), 0)))
			case "inputbox":
				return this.inputBox(
					ctx,
					bindArgs(args, names, ["prompt", "title", "default", "left", "top", "helpfile", "helpcontextid", "type"])
				)
			case "run":
				return this.run(ctx, bindArgs(args, names, RUN_PARAMS))
			case "caller":
				return host.caller === undefined ? errorValue(MACRO_NO_CALLER) : stringValue(host.caller)
			case "statusbar":
				noArgs(args)

				return host.statusBar === undefined ? FALSE : stringValue(host.statusBar)
			case "version":
				return stringValue(MACRO_APPLICATION_VERSION)
			case "name":
				return stringValue("Microsoft Excel")
			case "operatingsystem":
				return stringValue(MACRO_OPERATING_SYSTEM)
			// Identity is never exposed.
			case "username":
			case "organizationname":
			case "path":
			case "defaultfilepath":
			case "startuppath":
			case "templatespath":
			case "librarypath":
				return stringValue("")
			case "screenupdating":
				return booleanValue(host.flags.screenUpdating)
			case "enableevents":
				return booleanValue(host.flags.enableEvents)
			case "displayalerts":
				return booleanValue(host.flags.displayAlerts)
			case "interactive":
				return booleanValue(host.flags.interactive)
			case "displaystatusbar":
				return booleanValue(host.flags.displayStatusBar)
			case "calculation":
				return numberValue(host.calculation, "long")
			case "cutcopymode":
				return host.copied === undefined ? FALSE : numberValue(1, "long")
			// The engine recalculates as it writes; nothing to do.
			case "calculate":
			case "volatile":
				return EMPTY
			case "wait":
				return notSupported("Application.Wait")
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		const host = this.host

		noArgs(args)

		switch (name) {
			case "statusbar": {
				if (value.type === "boolean" && !value.value) {
					host.statusBar = undefined
					host.client.setStatus("")

					return EMPTY
				}

				// Kept as shown (sanitized and capped): the host holds it outside the heap ledger.
				const text = sanitizeDisplay(textArg(ctx, value), "status")

				host.statusBar = text
				host.client.setStatus(text)

				return EMPTY
			}
			// Accepted as no-ops: the values are kept for reading back.
			case "screenupdating":
				host.flags.screenUpdating = booleanArg(ctx, value)

				return EMPTY
			case "enableevents":
				host.flags.enableEvents = booleanArg(ctx, value)

				return EMPTY
			case "displayalerts":
				host.flags.displayAlerts = booleanArg(ctx, value)

				return EMPTY
			case "interactive":
				host.flags.interactive = booleanArg(ctx, value)

				return EMPTY
			case "displaystatusbar":
				host.flags.displayStatusBar = booleanArg(ctx, value)

				return EMPTY
			case "calculation":
				host.calculation = longArg(ctx, value)

				return EMPTY
			case "cutcopymode":
				// A Long: False is 0. Setting xlCopy or True leaves the copy as it is.
				if (longArg(ctx, value) === 0) {
					host.clip = undefined
					host.copied = undefined
				}

				return EMPTY
			default:
				return raise(438)
		}
	}

	// Application.Run(Macro, Arg1 … Arg30): a Sub or Function of a standard module of this project, by "Name",
	// "Module.Name" or "'Book.xlsm'!Name" with this file's name; its value is the Function's. A macro of another
	// document is refused.
	private run(ctx: MacroNativeContext, args: MacroArgs): MacroNativeResult {
		const text = textArg(ctx, required(args, 0)).trim()

		ctx.chargeSteps(text.length)

		const bang = text.lastIndexOf("!")
		const book = bang < 0 ? undefined : unquoteBook(text.slice(0, bang).trim())
		const workbook = this.host.workbookName

		if (
			text.includes("[") ||
			(book !== undefined && (workbook === undefined || !(sameName(book, workbook) || sameName(book, baseName(workbook)))))
		) {
			return ctx.refuse("documents", `Application.Run ${text}`, HOST_REFUSAL_ERROR)
		}

		const macro = bang < 0 ? text : text.slice(bang + 1).trim()
		const dot = macro.lastIndexOf(".")
		const moduleKey = dot < 0 ? undefined : macro.slice(0, dot).toLowerCase()
		const key = (dot < 0 ? macro : macro.slice(dot + 1)).toLowerCase()
		const program = ctx.program
		let found = -1

		ctx.chargeSteps(program.procedures.length)

		for (const proc of program.procedures) {
			const module = program.modules[proc.module]

			if (
				proc.key !== key ||
				(proc.kind !== "sub" && proc.kind !== "function") ||
				module === undefined ||
				(moduleKey !== undefined && module.key !== moduleKey)
			) {
				continue
			}

			if (module.kind !== "standard") {
				return notSupported("Application.Run of a procedure in a class, sheet or form module")
			}

			if (found >= 0) {
				return hostError(`The macro '${messageName(macro)}' is ambiguous`)
			}

			found = proc.index
		}

		if (found < 0) {
			return hostError(`Cannot run the macro '${messageName(macro)}'`)
		}

		let count = args.length

		while (count > 1 && args[count - 1] === undefined) {
			count--
		}

		const values: MacroValue[] = []

		for (let i = 1; i < count; i++) {
			values.push(args[i] ?? MISSING)
		}

		return { type: "call", procedure: found, args: values }
	}

	// Application.InputBox: False on Cancel; Type 1 a number, 2 text, 4 a Boolean, 8 a Range (any sum of them). For
	// Type 8 the page shows a range picker and answers the picked reference as A1 text, which is parsed here like any
	// address; a Range Default is sent as its address.
	private inputBox(ctx: MacroNativeContext, args: MacroArgs): MacroNativeResult {
		const prompt = textArg(ctx, required(args, 0))
		const title = args[1] === undefined ? undefined : textArg(ctx, args[1])
		const type = args[7] === undefined ? 2 : longArg(ctx, args[7])

		if (type <= 0 || (type & ~INPUTBOX_TYPES) !== 0) {
			return notSupported(`Application.InputBox Type:=${type}`)
		}

		const ask = (fallback: string | undefined): MacroNativeResult =>
			this.host.client.call(
				ctx,
				{
					op: "dialog.inputbox",
					prompt,
					type,
					...(title === undefined ? {} : { title }),
					...(fallback === undefined ? {} : { default: fallback })
				},
				result => {
					const answer = inputBoxAnswer(result)

					if (answer === undefined) {
						return FALSE
					}

					ctx.chargeSteps(answer.length)

					if ((type & 1) !== 0) {
						const number = parseNumericText(answer.trim())

						if (number !== undefined) {
							return numberValue(number, "double")
						}
					}

					if ((type & 4) !== 0) {
						const word = answer.trim().toUpperCase()

						if (word === "TRUE" || word === "FALSE") {
							return booleanValue(word === "TRUE")
						}
					}

					const text = (): MacroNativeResult => ((type & 2) !== 0 ? replyText(answer) : raise(13))

					return (type & 8) !== 0 ? this.pickedRange(ctx, answer, text) : text()
				}
			)

		const fallback = args[2]

		if (fallback === undefined) {
			return ask(undefined)
		}

		if (fallback instanceof Range && (type & 8) !== 0) {
			return this.rangeText(ctx, fallback, ask)
		}

		return ask(textArg(ctx, fallback))
	}

	// A Range's absolute address for a dialog: each area qualified by the sheet's name when it is not the active sheet.
	private rangeText(ctx: MacroNativeContext, range: Range, done: (text: string) => MacroNativeResult): MacroNativeResult {
		const host = this.host

		ctx.chargeSteps(range.areas.length)

		const parts = range.areas.map(area => a1Address(area, true, true))

		if (range.sheet === host.active) {
			return done(parts.join(","))
		}

		const sheet = range.sheet

		return host.withSheets(ctx, true, sheets => {
			const name = sheets.find(entry => entry.id === sheet)?.name

			if (name === undefined) {
				return raise(9)
			}

			const prefix = `${quotedSheet(name)}!`

			return done(parts.map(part => prefix + part).join(","))
		})
	}

	// The Range a Type 8 answer names: an A1 reference ("$A$1:$B$2", "=B3", "'My sheet'!A1,C3") on the active sheet or
	// on a worksheet named in it. Anything else (a defined name, another workbook, a sheet that is not a worksheet)
	// goes to other, the answer's reading as another allowed type or error 13.
	private pickedRange(ctx: MacroNativeContext, answer: string, other: () => MacroNativeResult): MacroNativeResult {
		const host = this.host
		let text = answer.trim()

		if (text.startsWith("=")) {
			text = text.slice(1).trim()
		}

		const ref = parseReference(ctx, text)

		if (ref === undefined) {
			return other()
		}

		const name = ref.sheet

		if (name === null) {
			return host.active === undefined ? other() : host.range(ctx, host.active, ref.areas)
		}

		return host.withSheets(ctx, true, sheets => {
			const found = sheets.find(entry => sameName(entry.name ?? null, name))

			return found === undefined || found.kind !== "worksheet" ? other() : host.range(ctx, found.id, ref.areas)
		})
	}
}

class Workbook extends ExcelObject {
	readonly className = "Workbook"

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "worksheets":
			case "sheets": {
				const worksheets = name === "worksheets"

				// Worksheets(i) is the collection's Item, which reads the list itself.
				if (args.length > 0) {
					ctx.ledger.charge(objectCost(0))

					return new Sheets(host, worksheets).member(ctx, "", args, names)
				}

				return host.withSheets(ctx, false, () => {
					ctx.ledger.charge(objectCost(0))

					return new Sheets(host, worksheets)
				})
			}
			case "names":
				return host.names(ctx, undefined, args, names)
			default:
				return this.simple(ctx, name, args)
		}
	}

	private simple(ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "application":
				return host.application
			case "parent":
				return host.application
			case "activesheet":
				return host.application.member(ctx, "activesheet", args, undefined)
			// The file's name as the page sent it; a path would be identity, so FullName is the name alone.
			case "name":
			case "fullname":
				noArgs(args)

				return stringValue(host.workbookName ?? "")
			case "path":
				noArgs(args)

				return stringValue("")
			case "codename":
				noArgs(args)

				return stringValue(host.workbookCodeName ?? "")
			default:
				return raise(438)
		}
	}
}

class Workbooks extends ExcelObject {
	readonly className = "Workbooks"

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "count":
				noArgs(args)

				return numberValue(1, "long")
			case "":
			case "item": {
				const index = required(bindArgs(args, names, ["index"]), 0)
				const workbook = this.host.workbookName

				if (index.type === "string") {
					return workbook !== undefined && (sameName(index.value, workbook) || sameName(index.value, baseName(workbook)))
						? this.host.workbook
						: raise(9)
				}

				return longArg(ctx, index) === 1 ? this.host.workbook : raise(9)
			}
			case "application":
			case "parent":
				return this.host.application
			default:
				return raise(438)
		}
	}

	enumerate(): MacroEnumerator {
		let done = false

		return {
			next: () => {
				if (done) {
					return undefined
				}

				done = true

				return this.host.workbook
			},
			visit: fn => {
				fn(this)
			}
		}
	}
}

// Worksheets (worksheets only) or Sheets (every sheet), in the order of the sheet list. Created only once the list is
// known in the run (Workbook.Worksheets reads it), so Count, Item and For Each are answered without another call.
class Sheets extends ExcelObject {
	readonly className: string
	private readonly worksheetsOnly: boolean

	constructor(host: ExcelHost, worksheetsOnly: boolean) {
		super(host)
		this.worksheetsOnly = worksheetsOnly
		this.className = worksheetsOnly ? "Worksheets" : "Sheets"
	}

	private entries(sheets: readonly SheetEntry[]): readonly SheetEntry[] {
		return this.worksheetsOnly ? sheets.filter(entry => entry.kind === "worksheet") : sheets
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "count":
				noArgs(args)

				return host.withSheets(ctx, false, sheets => numberValue(this.entries(sheets).length, "long"))
			case "":
			case "item": {
				const index = required(bindArgs(args, names, ["index"]), 0)

				if (index.type === "string") {
					const wanted = index.value

					if (wanted.length > SHEET_NAME_CHARS) {
						return raise(9)
					}

					return host.withSheets(ctx, true, sheets => {
						const found = this.entries(sheets).find(entry => sameName(entry.name ?? null, wanted))

						return found === undefined ? raise(9) : host.worksheet(ctx, found.id)
					})
				}

				const position = longArg(ctx, index)

				return host.withSheets(ctx, false, sheets => {
					const found = this.entries(sheets)[position - 1]

					return found === undefined || position < 1 ? raise(9) : host.worksheet(ctx, found.id)
				})
			}
			case "add":
				return this.add(ctx, bindArgs(args, names, ["before", "after", "count", "type"]))
			case "application":
				return host.application
			case "parent":
				return host.workbook
			default:
				return raise(438)
		}
	}

	// Add(Before, After): one new worksheet, before the active sheet by default (as Excel); it becomes the active sheet.
	private add(ctx: MacroNativeContext, args: MacroArgs): MacroNativeResult {
		const host = this.host
		const [before, after, count, type] = args

		if ((count !== undefined && longArg(ctx, count) !== 1) || type !== undefined) {
			return notSupported("Worksheets.Add Count or Type")
		}

		if (before !== undefined && after !== undefined) {
			return raise(1004)
		}

		const anchor = before ?? after
		let anchorId: SheetId | undefined

		if (anchor !== undefined) {
			if (!(anchor instanceof Worksheet)) {
				return raise(13)
			}

			anchorId = anchor.sheet
		}

		const sheets = host.sheets

		if (sheets === undefined) {
			return notSupported("Worksheets.Add before the sheets are read in this run")
		}

		const reference = anchorId ?? host.requireActive()
		const at = host.position(reference)

		if (at < 0) {
			return raise(9)
		}

		const index = after !== undefined ? at + 1 : at

		return host.command(ctx, { type: "sheet.add", index }, result => {
			const id = result.sheet

			if (typeof id !== "number" || !Number.isInteger(id) || id < 0) {
				return hostProtocolError("Invalid sheet.add reply")
			}

			sheets.splice(Math.min(index, sheets.length), 0, {
				id,
				name: undefined,
				kind: "worksheet",
				state: "visible",
				codeName: undefined
			})
			host.setSelection(id, { areas: [cellArea(0, 0)], row: 0, col: 0 })

			return host.worksheet(ctx, id)
		})
	}

	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		const sheets = this.host.sheets

		if (sheets === undefined) {
			return hostError("Read Worksheets again in this run")
		}

		const ids = this.entries(sheets).map(entry => entry.id)
		let position = 0

		ctx.chargeSteps(ids.length)

		return {
			next: () => {
				const id = ids[position]

				if (id === undefined) {
					return undefined
				}

				position++

				return this.host.worksheet(ctx, id)
			},
			visit: fn => {
				fn(this)
			}
		}
	}
}

class Worksheet extends ExcelObject {
	readonly className = "Worksheet"
	readonly sheet: SheetId

	constructor(host: ExcelHost, sheet: SheetId) {
		super(host)
		this.sheet = sheet
	}

	protected override returnsRange(name: string): boolean {
		return SHEET_RANGES.has(name)
	}

	private entry(sheets: readonly SheetEntry[]): SheetEntry {
		return sheets.find(entry => entry.id === this.sheet) ?? raise(9)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host
		const sheet = this.sheet

		switch (name) {
			case "name":
				noArgs(args)

				return host.withSheets(ctx, true, sheets => stringValue(this.entry(sheets).name ?? ""))
			case "index":
				noArgs(args)

				return host.withSheets(ctx, false, sheets => {
					this.entry(sheets)

					return numberValue(sheets.findIndex(entry => entry.id === sheet) + 1, "long")
				})
			case "visible":
				noArgs(args)

				return host.withSheets(ctx, false, sheets => {
					const state = this.entry(sheets).state

					return numberValue(
						state === "visible" ? XL.sheetVisible : state === "hidden" ? XL.sheetHidden : XL.sheetVeryHidden,
						"long"
					)
				})
			case "range":
				return host.rangeOf(ctx, sheet, bindArgs(args, names, ["cell1", "cell2"]))
			case "cells":
				return host.sheetPart(ctx, sheet, "cells", args, names)
			case "rows":
				return host.sheetPart(ctx, sheet, "rows", args, names)
			case "columns":
				return host.sheetPart(ctx, sheet, "columns", args, names)
			// UsedRange maps to the data region around A1.
			case "usedrange":
				noArgs(args)

				return host.query(ctx, { type: "dataRegion", sheet, row: 0, col: 0 }, result =>
					host.range(ctx, sheet, [regionArea(result)])
				)
			case "activate":
			case "select":
				return host.select(ctx, sheet)
			case "paste":
				return this.paste(ctx, bindArgs(args, names, ["destination", "link"]))
			case "application":
				return host.application
			case "parent":
				return host.workbook
			case "type":
				return numberValue(-4167, "long")
			case "codename":
				noArgs(args)

				return host.withSheets(ctx, false, sheets => stringValue(this.entry(sheets).codeName ?? ""))
			case "evaluate":
				return host.evaluate(ctx, textArg(ctx, required(bindArgs(args, names, ["name"]), 0)), sheet)
			case "calculate":
				return EMPTY
			case "shapes":
				return host.shapes(ctx, sheet, args, names)
			case "names":
				return host.names(ctx, sheet, args, names)
			case "delete":
			case "move":
			case "copy":
			case "protect":
			case "unprotect":
				return notSupported(`Worksheet.${name}`)
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		const host = this.host
		const sheet = this.sheet

		noArgs(args)

		switch (name) {
			case "name": {
				const text = textArg(ctx, value)

				if (text.length === 0 || text.length > SHEET_NAME_CHARS) {
					return hostError("Invalid sheet name")
				}

				return host.command(ctx, { type: "sheet.rename", sheet, name: text }, () => {
					const entry = host.sheets?.find(item => item.id === sheet)

					if (entry !== undefined) {
						entry.name = text
					}

					return EMPTY
				})
			}
			case "visible":
				return notSupported("Worksheet.Visible")
			default:
				return raise(438)
		}
	}

	// Worksheet.Paste [Destination]: the run's copy at Destination, or at the active cell.
	private paste(ctx: MacroNativeContext, args: MacroArgs): MacroNativeResult {
		const [destination, link] = args

		if (link !== undefined && booleanArg(ctx, link)) {
			return notSupported("Paste Link")
		}

		if (destination !== undefined) {
			if (!(destination instanceof Range) || destination.sheet !== this.sheet) {
				return hostError("Paste method of Worksheet class failed")
			}

			return destination.pasteClip(ctx, false)
		}

		const cell = this.host.activeCell

		if (cell === undefined || cell.sheet !== this.sheet) {
			return hostError("Paste method of Worksheet class failed")
		}

		return this.host.range(ctx, this.sheet, [cellArea(cell.row, cell.col)]).pasteClip(ctx, false)
	}
}

// What a worksheet's document module stands for: `Me` and the unqualified Range, Cells, Rows, Columns and Evaluate of
// code in the module are that sheet's, as in Excel, never the active sheet's. The sheet is the one whose codeName is
// the module's name; when the page sent no such codeName, every member is "Not supported in Filen" rather than run
// against another sheet.
class SheetModule extends ExcelObject {
	readonly className = "Worksheet"
	private readonly moduleName: string

	constructor(host: ExcelHost, moduleName: string) {
		super(host)
		this.moduleName = moduleName
	}

	private resolve(ctx: MacroNativeContext, fn: (sheet: Worksheet) => MacroNativeResult): MacroNativeResult {
		const host = this.host

		return host.withSheets(ctx, false, sheets => {
			const entry = sheets.find(item => item.codeName !== undefined && sameName(item.codeName, this.moduleName))

			return entry === undefined
				? notSupported("code in a sheet's module that uses its sheet (the sheet is not known)")
				: fn(host.worksheet(ctx, entry.id))
		})
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		return this.resolve(ctx, sheet => ({ type: "invoke", target: sheet, name, args, names, assign: undefined }))
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		return this.resolve(ctx, sheet => ({ type: "invoke", target: sheet, name, args, names, assign: { value, set: false } }))
	}
}

// Worksheet.Shapes: Count, Item(index or name), For Each, over the snapshot the page sent.
class Shapes extends ExcelObject {
	readonly className = "Shapes"
	private readonly sheet: SheetId
	private readonly list: readonly MacroShapeInfo[]
	private readonly cost: number

	constructor(host: ExcelHost, sheet: SheetId, list: readonly MacroShapeInfo[]) {
		super(host)
		this.sheet = sheet
		this.list = list
		this.cost = listBytes(list.length, list, shape => shape.name.length + shape.onAction.length)
	}

	override bytes(): number {
		return this.cost
	}

	private shape(ctx: MacroNativeContext, index: number): Shape {
		const info = this.list[index] ?? raise(9)

		ctx.ledger.charge(objectCost(1))

		return new Shape(this.host, this.sheet, info)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "count":
				noArgs(args)

				return numberValue(this.list.length, "long")
			case "":
			case "item": {
				const index = required(bindArgs(args, names, ["index"]), 0)

				if (index.type === "string") {
					ctx.chargeSteps(this.list.length)

					const wanted = index.value
					const at = this.list.findIndex(shape => sameName(shape.name, wanted))

					return at < 0 ? hostError("The item with the specified name wasn't found") : this.shape(ctx, at)
				}

				const position = longArg(ctx, index)

				return position < 1 ? raise(9) : this.shape(ctx, position - 1)
			}
			case "application":
				return this.host.application
			case "parent":
				return this.host.worksheet(ctx, this.sheet)
			default:
				return raise(438)
		}
	}

	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		let position = 0

		return {
			next: () => (position < this.list.length ? this.shape(ctx, position++) : undefined),
			visit: fn => {
				fn(this)
			}
		}
	}
}

// A shape: Name and OnAction, read only (a macro cannot change what a click runs).
class Shape extends ExcelObject {
	readonly className = "Shape"
	private readonly sheet: SheetId
	private readonly info: MacroShapeInfo

	constructor(host: ExcelHost, sheet: SheetId, info: MacroShapeInfo) {
		super(host)
		this.sheet = sheet
		this.info = info
	}

	override bytes(): number {
		return objectCost(1)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		noArgs(args)

		switch (name) {
			case "name":
				return stringValue(this.info.name)
			case "onaction":
				return stringValue(this.info.onAction)
			case "application":
				return this.host.application
			case "parent":
				return this.host.worksheet(ctx, this.sheet)
			default:
				return raise(438)
		}
	}

	protected override put(_ctx: MacroNativeContext, name: string): MacroNativeResult {
		return name === "name" || name === "onaction" ? notSupported(`changing Shape.${name}`) : raise(438)
	}
}

// Workbook.Names and Worksheet.Names, read only: Count, Item(index or name), For Each, over the snapshot the page sent.
class Names extends ExcelObject {
	readonly className = "Names"
	private readonly list: readonly NameEntry[]
	// Of one worksheet: its names are found without the sheet too. The workbook's may have one of each sheet.
	private readonly local: boolean
	private readonly cost: number

	constructor(host: ExcelHost, list: readonly NameEntry[], local: boolean) {
		super(host)
		this.list = list
		this.local = local
		this.cost = listBytes(list.length, list, nameChars)
	}

	override bytes(): number {
		return this.cost
	}

	private entry(ctx: MacroNativeContext, index: number): Name {
		const entry = this.list[index] ?? raise(9)

		ctx.ledger.charge(objectCost(1))

		return new Name(this.host, entry)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "count":
				noArgs(args)

				return numberValue(this.list.length, "long")
			case "":
			case "item": {
				const [index, indexLocal, refersTo] = bindArgs(args, names, ["index", "indexlocal", "refersto"])

				if (indexLocal !== undefined || refersTo !== undefined) {
					return notSupported("Names.Item IndexLocal or RefersTo")
				}

				const key = required([index], 0)

				if (key.type === "string") {
					ctx.chargeSteps(this.list.length)

					// A built-in name is found by the file's spelling too ("Sheet1!_xlnm.Print_Area").
					const bang = key.value.lastIndexOf("!") + 1
					const wanted = key.value.slice(0, bang) + shownDefinedName(key.value.slice(bang))
					const at = this.list.findIndex(
						entry => sameName(entry.name, wanted) || (this.local && sameDefinedName(entry.fileName, wanted))
					)

					return at < 0 ? hostError("Method 'Item' of object 'Names' failed") : this.entry(ctx, at)
				}

				const position = longArg(ctx, key)

				return position < 1 ? raise(9) : this.entry(ctx, position - 1)
			}
			case "add":
				return notSupported("Names.Add")
			case "application":
				return this.host.application
			case "parent":
				return this.host.workbook
			default:
				return raise(438)
		}
	}

	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		let position = 0

		return {
			next: () => (position < this.list.length ? this.entry(ctx, position++) : undefined),
			visit: fn => {
				fn(this)
			}
		}
	}
}

// A defined name, read only: Name, RefersTo (en-US), Value, Visible, and RefersToRange when it refers to cells. Its
// relative references read from the active cell, as in Excel.
class Name extends ExcelObject {
	readonly className = "Name"
	private readonly entry: NameEntry

	constructor(host: ExcelHost, entry: NameEntry) {
		super(host)
		this.entry = entry
	}

	override bytes(): number {
		return objectCost(1)
	}

	protected override returnsRange(name: string): boolean {
		return name === "referstorange"
	}

	// The page sends the file's text, whose relative references are as read from A1.
	private refersTo(ctx: MacroNativeContext): string {
		const text = this.entry.refersTo
		const cell = this.host.activeCell

		if (cell === undefined) {
			return text
		}

		ctx.chargeSteps(text.length)

		const read = definedNameAt({ name: this.entry.fileName, formula: text }, cell.row, cell.col)

		return read === text ? text : detachText(read)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		const entry = this.entry

		noArgs(args)

		switch (name) {
			case "":
			case "name":
			case "namelocal":
				return stringValue(name === "" ? this.refersTo(ctx) : entry.name)
			case "refersto":
			case "referstolocal":
			case "value":
				return stringValue(this.refersTo(ctx))
			case "visible":
				return booleanValue(entry.visible)
			case "referstorange": {
				const refersTo = this.refersTo(ctx)
				const text = refersTo.startsWith("=") ? refersTo.slice(1) : refersTo
				const ref = parseReference(ctx, text)

				return ref === undefined || ref.sheet === null
					? hostError("Method 'RefersToRange' of object 'Name' failed")
					: this.host.rangeOf(ctx, undefined, [stringValue(text)])
			}
			case "application":
				return this.host.application
			case "parent":
				return this.host.workbook
			default:
				return raise(438)
		}
	}

	protected override put(_ctx: MacroNativeContext, name: string): MacroNativeResult {
		return name === "name" || name === "refersto" || name === "value" || name === "visible"
			? notSupported(`changing Name.${name}`)
			: raise(438)
	}
}

function regionArea(result: unknown): Area {
	const area = result as Partial<Record<keyof SheetRange, unknown>> | null

	if (
		area === null ||
		typeof area !== "object" ||
		typeof area.startRow !== "number" ||
		typeof area.startCol !== "number" ||
		typeof area.endRow !== "number" ||
		typeof area.endCol !== "number"
	) {
		return hostProtocolError("Invalid data region")
	}

	const next = { startRow: area.startRow, startCol: area.startCol, endRow: area.endRow, endCol: area.endCol }

	return validArea(next) ? next : hostProtocolError("Invalid data region")
}

function cellResult(result: unknown): { readonly row: number; readonly col: number } {
	const cell = result as { row?: unknown; col?: unknown } | null

	if (
		cell === null ||
		typeof cell !== "object" ||
		typeof cell.row !== "number" ||
		typeof cell.col !== "number" ||
		!inSheet(cell.row, cell.col)
	) {
		return hostProtocolError("Invalid cell")
	}

	return { row: cell.row, col: cell.col }
}

const ITEM_PARAMS: readonly string[] = ["rowindex", "columnindex"]
const ADDRESS_PARAMS: readonly string[] = ["rowabsolute", "columnabsolute", "referencestyle", "external", "relativeto"]
const SORT_PARAMS: readonly string[] = [
	"key1",
	"order1",
	"key2",
	"type",
	"order2",
	"key3",
	"order3",
	"header",
	"ordercustom",
	"matchcase",
	"orientation",
	"sortmethod",
	"dataoption1",
	"dataoption2",
	"dataoption3"
]
const FIND_PARAMS: readonly string[] = [
	"what",
	"after",
	"lookin",
	"lookat",
	"searchorder",
	"searchdirection",
	"matchcase",
	"matchbyte",
	"searchformat"
]
const PASTE_PARAMS: readonly string[] = ["paste", "operation", "skipblanks", "transpose"]

class Range extends ExcelObject {
	readonly className = "Range"
	readonly sheet: SheetId
	readonly areas: readonly Area[]
	readonly unit: Unit

	constructor(host: ExcelHost, sheet: SheetId, areas: readonly Area[], unit: Unit) {
		super(host)
		this.sheet = sheet
		this.areas = areas
		this.unit = unit
	}

	get first(): Area {
		return this.areas[0] ?? terminate("internal", "Empty range")
	}

	override bytes(): number {
		return objectCost(this.areas.length)
	}

	protected override returnsRange(name: string): boolean {
		return RANGE_RANGES.has(name)
	}

	private derive(ctx: MacroNativeContext, areas: readonly Area[], unit: Unit = "cells"): Range {
		return this.host.range(ctx, this.sheet, areas, unit)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "":
				return args.length > 0 ? this.item(ctx, args, names) : this.readValues(ctx, false)
			case "value":
				this.valueArgs(ctx, args, names)

				return this.readValues(ctx, false)
			case "value2":
				noArgs(args)

				return this.readValues(ctx, true)
			case "formula":
				noArgs(args)

				return this.readFormulas(ctx)
			case "hasformula":
				noArgs(args)

				return this.readHasFormula(ctx)
			case "formular1c1":
			case "formulaarray":
				return notSupported(`Range.${name}`)
			case "text":
				noArgs(args)

				return this.readText(ctx)
			case "numberformat":
				noArgs(args)

				return this.readStyle(
					ctx,
					style => style.numFmt,
					value => stringValue(value)
				)
			case "horizontalalignment":
				noArgs(args)

				return this.readStyle(
					ctx,
					style => (style.align === null ? XL.general : (HORIZONTAL.get(style.align) ?? XL.general)),
					value => numberValue(value, "long")
				)
			case "verticalalignment":
				noArgs(args)

				return this.readStyle(
					ctx,
					style => (style.valign === null ? XL.bottom : (VERTICAL.get(style.valign) ?? XL.bottom)),
					value => numberValue(value, "long")
				)
			case "wraptext":
				noArgs(args)

				return this.readStyle(
					ctx,
					style => style.wrap,
					value => booleanValue(value)
				)
			case "font":
				noArgs(args)
				ctx.ledger.charge(objectCost(0))

				return new Font(host, this)
			case "interior":
				noArgs(args)
				ctx.ledger.charge(objectCost(0))

				return new Interior(host, this)
			case "address":
				return this.address(ctx, bindArgs(args, names, ADDRESS_PARAMS))
			case "row":
				noArgs(args)

				return numberValue(this.first.startRow + 1, "long")
			case "column":
				noArgs(args)

				return numberValue(this.first.startCol + 1, "long")
			case "count":
			case "countlarge": {
				noArgs(args)

				const count = this.count()

				if (name === "countlarge") {
					return numberValue(count, "double")
				}

				return count > 2_147_483_647 ? raise(6) : numberValue(count, "long")
			}
			case "cells":
				return args.length === 0
					? this.derive(ctx, this.areas, "cells")
					: this.derive(ctx, this.areas, "cells").item(ctx, args, names)
			case "rows":
				return args.length === 0
					? this.derive(ctx, this.areas, "rows")
					: this.derive(ctx, this.areas, "rows").item(ctx, args, names)
			case "columns":
				return args.length === 0
					? this.derive(ctx, this.areas, "columns")
					: this.derive(ctx, this.areas, "columns").item(ctx, args, names)
			case "item":
				return this.item(ctx, args, names)
			case "offset":
				return this.offset(ctx, bindArgs(args, names, ["rowoffset", "columnoffset"]))
			case "resize":
				return this.resize(ctx, bindArgs(args, names, ["rowsize", "columnsize"]))
			case "end":
				return this.end(ctx, required(bindArgs(args, names, ["direction"]), 0))
			case "currentregion": {
				noArgs(args)

				const first = this.first

				return host.query(ctx, { type: "dataRegion", sheet: this.sheet, row: first.startRow, col: first.startCol }, result =>
					this.derive(ctx, [regionArea(result)])
				)
			}
			case "entirerow":
				noArgs(args)

				return this.derive(
					ctx,
					this.areas.map(area => ({ startRow: area.startRow, endRow: area.endRow, startCol: 0, endCol: LAST_COL })),
					"rows"
				)
			case "entirecolumn":
				noArgs(args)

				return this.derive(
					ctx,
					this.areas.map(area => ({ startRow: 0, endRow: LAST_ROW, startCol: area.startCol, endCol: area.endCol })),
					"columns"
				)
			case "areas":
				if (args.length > 0) {
					return this.areaItem(ctx, required(args, 0))
				}

				ctx.ledger.charge(objectCost(0))

				return new Areas(host, this)
			case "worksheet":
				noArgs(args)

				return host.worksheet(ctx, this.sheet)
			case "parent":
				noArgs(args)

				return host.worksheet(ctx, this.sheet)
			case "application":
				return host.application
			case "insert":
				return this.axis(ctx, "axis.insert")
			case "delete":
				return this.axis(ctx, "axis.delete")
			case "clearcontents":
				return this.clear(ctx, "contents")
			case "clearformats":
				return this.clear(ctx, "formats")
			case "clear":
				return this.clear(ctx, "all")
			case "copy":
				return this.copy(ctx, bindArgs(args, names, ["destination"]))
			case "pastespecial":
				return this.pasteSpecial(ctx, bindArgs(args, names, PASTE_PARAMS))
			case "sort":
				return this.sort(ctx, bindArgs(args, names, SORT_PARAMS))
			case "find":
				return this.find(ctx, bindArgs(args, names, FIND_PARAMS))
			case "findnext":
				return this.findAgain(ctx, bindArgs(args, names, ["after"])[0], "after")
			case "findprevious":
				return this.findAgain(ctx, bindArgs(args, names, ["after"])[0], "before")
			case "select":
				return this.select(ctx, false)
			case "activate":
				return this.select(ctx, true)
			case "rowheight":
				noArgs(args)

				return this.readAxisSize(ctx, "rows")
			case "columnwidth":
				noArgs(args)

				return this.readAxisSize(ctx, "cols")
			case "cut":
				return notSupported("Range.Cut")
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		switch (name) {
			case "":
				if (args.length > 0) {
					return this.item(ctx, args, names).write(ctx, value)
				}

				return this.write(ctx, value)
			case "value":
				this.valueArgs(ctx, args, names)

				return this.write(ctx, value)
			case "value2":
			case "formula":
				noArgs(args)

				return this.write(ctx, value)
			case "formular1c1":
			case "formulaarray":
				return notSupported(`Range.${name}`)
			case "numberformat": {
				noArgs(args)

				const text = textArg(ctx, value)

				if (text.length > NUMBER_FORMAT_CHARS) {
					return hostError("Unable to set the NumberFormat property of the Range class")
				}

				return this.format(ctx, { numFmt: text })
			}
			case "horizontalalignment": {
				noArgs(args)

				const code = longArg(ctx, value)
				const align = code === XL.general ? null : HORIZONTAL_OF.get(code)

				return align === undefined
					? hostError("Unable to set the HorizontalAlignment property of the Range class")
					: this.format(ctx, { align })
			}
			case "verticalalignment": {
				noArgs(args)

				const valign = VERTICAL_OF.get(longArg(ctx, value))

				return valign === undefined
					? hostError("Unable to set the VerticalAlignment property of the Range class")
					: this.format(ctx, { valign })
			}
			case "wraptext":
				noArgs(args)

				return this.format(ctx, { wrap: booleanArg(ctx, value) })
			case "rowheight":
				noArgs(args)

				return this.resizeAxis(ctx, "rows", numberArg(ctx, value))
			case "columnwidth":
				noArgs(args)

				return this.resizeAxis(ctx, "cols", numberArg(ctx, value))
			default:
				return raise(438)
		}
	}

	// Value's optional RangeValueDataType: only the default.
	private valueArgs(ctx: MacroNativeContext, args: readonly MacroValue[], names: MacroArgNames): void {
		const kind = bindArgs(args, names, ["rangevaluedatatype"])[0]

		if (kind !== undefined && longArg(ctx, kind) !== XL.rangeValueDefault) {
			notSupported("Range.Value with a data type")
		}
	}

	private count(): number {
		const first = this.first

		switch (this.unit) {
			case "rows":
				return areaRows(first)
			case "columns":
				return areaCols(first)
			default:
				return cellsOf(this.areas)
		}
	}

	// Item(RowIndex, [ColumnIndex]) relative to the first area's top-left (indices past the range are allowed, as in
	// Excel); with one index, the i-th row, column or cell (cells run along the first area's rows).
	item(ctx: MacroNativeContext, args: readonly MacroValue[], names: MacroArgNames): Range {
		const bound = bindArgs(args, names, ITEM_PARAMS)
		const first = this.first
		const rowArg = required(bound, 0)
		const colArg = bound[1]

		if (colArg !== undefined) {
			const row = first.startRow + indexArg(ctx, rowArg, false) - 1
			const col = first.startCol + indexArg(ctx, colArg, true) - 1

			return this.derive(ctx, [cellArea(row, col)])
		}

		switch (this.unit) {
			case "rows": {
				const row = first.startRow + indexArg(ctx, rowArg, false) - 1

				return this.derive(ctx, [areaOf(row, first.startCol, row, first.endCol)])
			}
			case "columns": {
				const col = first.startCol + indexArg(ctx, rowArg, true) - 1

				return this.derive(ctx, [areaOf(first.startRow, col, first.endRow, col)])
			}
			default: {
				const index = indexArg(ctx, rowArg, false) - 1
				const width = areaCols(first)
				const row = first.startRow + Math.floor(index / width)
				const col = first.startCol + (((index % width) + width) % width)

				return this.derive(ctx, [cellArea(row, col)])
			}
		}
	}

	private areaItem(ctx: MacroNativeContext, index: MacroValue): Range {
		const position = longArg(ctx, index)
		const area = this.areas[position - 1]

		return area === undefined || position < 1 ? raise(9) : this.derive(ctx, [area])
	}

	private offset(ctx: MacroNativeContext, args: MacroArgs): Range {
		const rows = args[0] === undefined ? 0 : longArg(ctx, args[0])
		const cols = args[1] === undefined ? 0 : longArg(ctx, args[1])

		ctx.chargeSteps(this.areas.length)

		return this.derive(
			ctx,
			this.areas.map(area => areaOf(area.startRow + rows, area.startCol + cols, area.endRow + rows, area.endCol + cols)),
			this.unit
		)
	}

	private resize(ctx: MacroNativeContext, args: MacroArgs): Range {
		const first = this.first
		const rows = args[0] === undefined ? areaRows(first) : longArg(ctx, args[0])
		const cols = args[1] === undefined ? areaCols(first) : longArg(ctx, args[1])

		if (rows < 1 || cols < 1) {
			return hostError("Resize needs at least one row and column")
		}

		return this.derive(ctx, [areaOf(first.startRow, first.startCol, first.startRow + rows - 1, first.startCol + cols - 1)])
	}

	// End(Direction): where Ctrl+arrow lands from the first cell.
	private end(ctx: MacroNativeContext, direction: MacroValue): MacroNativeResult {
		const way = DIRECTIONS.get(longArg(ctx, direction))

		if (way === undefined) {
			return hostError("Invalid direction")
		}

		const first = this.first

		return this.host.query(
			ctx,
			{ type: "navigate", sheet: this.sheet, row: first.startRow, col: first.startCol, direction: way },
			result => {
				const cell = cellResult(result)

				return this.derive(ctx, [cellArea(cell.row, cell.col)])
			}
		)
	}

	// Address(RowAbsolute, ColumnAbsolute, ReferenceStyle, External, RelativeTo).
	private address(ctx: MacroNativeContext, args: MacroArgs): MacroNativeResult {
		const [rowAbsArg, colAbsArg, styleArg, externalArg, relativeTo] = args
		const rowAbs = rowAbsArg === undefined || booleanArg(ctx, rowAbsArg)
		const colAbs = colAbsArg === undefined || booleanArg(ctx, colAbsArg)
		const style = styleArg === undefined ? XL.a1 : longArg(ctx, styleArg)

		if (externalArg !== undefined && booleanArg(ctx, externalArg)) {
			return notSupported("Range.Address External:=True")
		}

		if (style !== XL.a1 && style !== XL.r1c1) {
			return raise(5)
		}

		let originRow = 0
		let originCol = 0

		if (relativeTo !== undefined) {
			if (!(relativeTo instanceof Range)) {
				return raise(13)
			}

			originRow = relativeTo.first.startRow
			originCol = relativeTo.first.startCol
		}

		ctx.chargeSteps(this.areas.length)

		const parts = this.areas.map(area =>
			style === XL.a1 ? a1Address(area, rowAbs, colAbs) : r1c1Address(area, rowAbs, colAbs, originRow, originCol)
		)

		return stringValue(parts.join(","))
	}

	// Value, Value2: a scalar for one cell, a 2-D array (1-based) for more; the first area of several.
	private readValues(ctx: MacroNativeContext, value2: boolean): MacroNativeResult {
		return this.host.client.read(ctx, this.sheet, this.first, "values", view => {
			if (view.rows === 1 && view.cols === 1) {
				return cellValue(view, 0, 0, value2)
			}

			const array = ctx.newArray([
				[1, view.rows],
				[1, view.cols]
			])

			for (let r = 0; r < view.rows; r++) {
				for (let c = 0; c < view.cols; c++) {
					array.data[r + c * view.rows] = cellValue(view, r, c, value2)
				}
			}

			return array
		})
	}

	private readFormulas(ctx: MacroNativeContext): MacroNativeResult {
		return this.host.client.read(ctx, this.sheet, this.first, "formulas", view => {
			if (view.rows === 1 && view.cols === 1) {
				return stringValue(view.text(0, 0))
			}

			const array = this.textArray(ctx, view)

			return array
		})
	}

	private textArray(ctx: MacroNativeContext, view: MacroCellView): MacroArray {
		const array = ctx.newArray([
			[1, view.rows],
			[1, view.cols]
		])

		for (let r = 0; r < view.rows; r++) {
			for (let c = 0; c < view.cols; c++) {
				array.data[r + c * view.rows] = stringValue(view.text(r, c))
			}
		}

		return array
	}

	// HasFormula: True or False for every cell alike, Null when mixed.
	private readHasFormula(ctx: MacroNativeContext): MacroNativeResult {
		return this.host.client.read(ctx, this.sheet, this.first, "formulas", view => {
			ctx.chargeSteps(view.rows * view.cols)

			let result: boolean | undefined

			for (let r = 0; r < view.rows; r++) {
				for (let c = 0; c < view.cols; c++) {
					const has = view.text(r, c).startsWith("=")

					if (result !== undefined && result !== has) {
						return NULL
					}

					result = has
				}
			}

			return booleanValue(result === true)
		})
	}

	// Text: the shown text, the same for every cell, else Null.
	private readText(ctx: MacroNativeContext): MacroNativeResult {
		return this.host.client.read(ctx, this.sheet, this.first, "text", view => {
			ctx.chargeSteps(view.rows * view.cols)

			const text = view.text(0, 0)

			for (let r = 0; r < view.rows; r++) {
				for (let c = 0; c < view.cols; c++) {
					if (view.text(r, c) !== text) {
						return NULL
					}
				}
			}

			return stringValue(text)
		})
	}

	// A format property of the first area: its value when every cell has the same, else Null.
	readStyle<T extends string | number | boolean>(
		ctx: MacroNativeContext,
		pick: (style: MacroCellStyle) => T,
		toValue: (value: T) => MacroValue
	): MacroNativeResult {
		return this.host.client.read(ctx, this.sheet, this.first, "formats", view => {
			ctx.chargeSteps(view.rows * view.cols)

			let result: T | undefined
			let last: MacroCellStyle | undefined

			for (let r = 0; r < view.rows; r++) {
				for (let c = 0; c < view.cols; c++) {
					const style = view.style(r, c) ?? hostProtocolError("Invalid formats reply")

					if (style === last) {
						continue
					}

					last = style

					const value = pick(style)

					if (result !== undefined && result !== value) {
						return NULL
					}

					result = value
				}
			}

			return result === undefined ? NULL : toValue(result)
		})
	}

	// Writes value to every cell (an array element by element), then ends the statement's writes.
	write(ctx: MacroNativeContext, value: MacroValue): MacroNativeResult {
		const client = this.host.client
		const cells = cellsOf(this.areas)

		if (cells > MACRO_BRIDGE_LIMITS.cellsWrittenPerRun) {
			return terminate("hostBudget", BUDGET_MESSAGE)
		}

		if (value.type === "array" && value.dims.length > 2) {
			return raise(13)
		}

		ctx.chargeSteps(cells)

		// A formula written to many cells moves its relative references cell by cell, as Excel fills it.
		const formula = value.type === "string" && value.value.startsWith("=") && cells > 1 ? value.value : undefined
		let translate: ((rows: number, cols: number) => string) | undefined

		if (formula !== undefined) {
			if (formula.length > SHEET_MAX_FORMULA_TEXT + 1) {
				return hostError("Formula too long")
			}

			ctx.chargeSteps(formula.length * cells)
			translate = formulaTranslator(formula.slice(1))
		}

		const first = this.first

		this.host.copied = undefined

		for (const area of this.areas) {
			for (let r = 0; r <= area.endRow - area.startRow; r++) {
				for (let c = 0; c <= area.endCol - area.startCol; c++) {
					const row = area.startRow + r
					const col = area.startCol + c

					if (translate !== undefined) {
						client.put(this.sheet, row, col, MACRO_CELL.ENTRY, 0, `=${translate(row - first.startRow, col - first.startCol)}`)
						continue
					}

					this.putCell(row, col, writtenElement(value, r, c))
				}
			}
		}

		return client.endWrite(ctx)
	}

	private putCell(row: number, col: number, value: MacroValue): void {
		const client = this.host.client

		switch (value.type) {
			case "empty":
			case "null":
				client.put(this.sheet, row, col, MACRO_CELL.EMPTY, 0)
				break
			case "boolean":
				client.put(this.sheet, row, col, MACRO_CELL.BOOLEAN, value.value ? 1 : 0)
				break
			case "number":
				client.put(this.sheet, row, col, MACRO_CELL.NUMBER, value.value)
				break
			case "date":
				client.put(this.sheet, row, col, MACRO_CELL.DATE, value.value)
				break
			case "string":
				client.put(this.sheet, row, col, MACRO_CELL.ENTRY, 0, value.value)
				break
			case "error":
				client.put(this.sheet, row, col, MACRO_CELL.ERROR, value.code)
				break
			case "nothing":
				return raise(91)
			default:
				return raise(13)
		}
	}

	format(ctx: MacroNativeContext, patch: MacroFormatPatch): MacroNativeResult {
		return this.host.command(ctx, { type: "format.apply", sheet: this.sheet, ranges: this.areas, patch })
	}

	private clear(ctx: MacroNativeContext, what: "contents" | "formats" | "all"): MacroNativeResult {
		this.host.copied = undefined

		return this.host.command(ctx, { type: "cells.clear", sheet: this.sheet, ranges: this.areas, what })
	}

	// Insert and Delete of whole rows or columns (EntireRow.Insert, Rows(3).Delete).
	private axis(ctx: MacroNativeContext, type: "axis.insert" | "axis.delete"): MacroNativeResult {
		const rows = this.unit === "rows" || this.areas.every(wholeRows)
		const cols = !rows && (this.unit === "columns" || this.areas.every(wholeCols))

		if ((rows && !this.areas.every(wholeRows)) || (cols && !this.areas.every(wholeCols)) || (!rows && !cols)) {
			return notSupported(`Range.${type === "axis.insert" ? "Insert" : "Delete"} of part of a row or column`)
		}

		const axis: SheetAxis = rows ? "rows" : "cols"
		const { copied } = this.host

		ctx.chargeSteps(this.areas.length)

		if (type === "axis.delete") {
			this.host.copied = undefined
		} else if (copied !== undefined) {
			return this.insertCopied(ctx, axis, copied)
		}

		return this.host.command(ctx, { type, sheet: this.sheet, axis, spans: spansOf(this.areas, axis) })
	}

	// Insert while a copy is pending: as many rows as it holds, or several times as many when the range spans that many,
	// each filled with the copy. The insert moves the references the copied cells hold, so they are copied again where it
	// left them.
	private insertCopied(ctx: MacroNativeContext, axis: SheetAxis, copied: NonNullable<ExcelHost["copied"]>): MacroNativeResult {
		const host = this.host
		const { sheet, area, rows: size } = copied
		const at = this.first.startRow
		const count = areaRows(this.first) === 1 ? size : areaRows(this.first)

		if (
			axis !== "rows" ||
			!wholeRows(area) ||
			this.areas.length > 1 ||
			count % size !== 0 ||
			count * SHEET_MAX_COLS > SHEET_MAX_EDIT_CELLS ||
			(sheet === this.sheet && at > area.startRow && at <= area.endRow)
		) {
			return notSupported("inserting these copied cells")
		}

		const target = areaOf(at, 0, at + count - 1, LAST_COL)
		const moved = sheet === this.sheet && at <= area.startRow ? count : 0
		const source = areaOf(area.startRow + moved, 0, area.endRow + moved, LAST_COL)
		const inserted = this.derive(ctx, [target])

		return host.command(ctx, { type: "axis.insert", sheet: this.sheet, axis, spans: [{ at, count }] }, () =>
			host.copy(ctx, sheet, source, (clip, rows) => {
				host.clip = clip
				host.copied = { sheet, area: source, rows }

				return inserted.pasteFrom(ctx, clip, false)
			})
		)
	}

	// RowHeight (points) or ColumnWidth (characters) as axis.resize pixels, within the sizes a sheet has: 255 characters
	// and their padding are past the widest column, and a height under half a pixel rounds to none.
	private resizeAxis(ctx: MacroNativeContext, axis: SheetAxis, size: number): MacroNativeResult {
		const max = axis === "rows" ? MAX_ROW_HEIGHT_POINTS : MAX_COLUMN_WIDTH_CHARS

		if (!(size >= 0 && size <= max)) {
			return hostError(`Unable to set the ${axis === "rows" ? "RowHeight" : "ColumnWidth"} property of the Range class`)
		}

		if (size === 0) {
			return notSupported("hiding rows or columns through their size")
		}

		const spans = spansOf(this.areas, axis)
		let count = 0

		for (const span of spans) {
			count += span.count
		}

		if (count > MAX_RESIZE_TARGETS) {
			return hostError("Too many rows or columns to resize")
		}

		ctx.ledger.charge(count * 8)
		ctx.chargeSteps(count)

		const indices = new Uint32Array(count)
		const sizes = new Float32Array(count)
		const pixels = clampSize(axis, axis === "rows" ? rowHeightPixels(size) : columnWidthPixels(size, this.host.digitPx))
		let at = 0

		for (const span of spans) {
			for (let i = 0; i < span.count; i++) {
				indices[at] = span.at + i
				sizes[at] = pixels
				at++
			}
		}

		return this.host.command(ctx, { type: "axis.resize", sheet: this.sheet, axis, indices, sizes })
	}

	// RowHeight (points) or ColumnWidth (characters) of every row or column the range spans: Null when they differ.
	private readAxisSize(ctx: MacroNativeContext, axis: SheetAxis): MacroNativeResult {
		const spans = spansOf(this.areas, axis)

		ctx.chargeSteps(spans.length)

		return this.host.query(ctx, { type: "axisSize", sheet: this.sheet, axis, spans }, result => {
			const size = (result as { size?: unknown } | null)?.size

			if (size === null) {
				return NULL
			}

			if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
				return hostProtocolError("Invalid size reply")
			}

			return numberValue(axis === "rows" ? rowHeightPoints(size) : columnWidthChars(size, this.host.digitPx), "double")
		})
	}

	// Copy: the cells into the session's own clip (never the system clipboard), for a later PasteSpecial.
	// Copy Destination:= pastes that copy at Destination at once (two calls, the paste after the copy's reply) and,
	// as in Excel, leaves the clip a later PasteSpecial uses unchanged.
	private copy(ctx: MacroNativeContext, args: MacroArgs): MacroNativeResult {
		const destination = args[0]

		if (destination !== undefined && !(destination instanceof Range)) {
			return destination.type === "nothing" ? raise(91) : raise(13)
		}

		if (this.areas.length > 1 || (destination !== undefined && destination.areas.length > 1)) {
			return hostError("That command cannot be used on multiple selections")
		}

		return this.host.copy(ctx, this.sheet, this.first, (clip, rows) => {
			if (destination !== undefined) {
				return destination.pasteFrom(ctx, clip, false)
			}

			this.host.clip = clip
			this.host.copied = { sheet: this.sheet, area: this.first, rows }

			return EMPTY
		})
	}

	// PasteSpecial(Paste, Operation, SkipBlanks, Transpose): everything or values only, of the run's copy.
	private pasteSpecial(ctx: MacroNativeContext, args: MacroArgs): MacroNativeResult {
		const [paste, operation, skipBlanks, transpose] = args
		const kind = paste === undefined ? XL.pasteAll : longArg(ctx, paste)

		if (kind !== XL.pasteAll && kind !== XL.pasteValues) {
			return notSupported("PasteSpecial of this kind")
		}

		if (
			(operation !== undefined && longArg(ctx, operation) !== XL.none) ||
			(skipBlanks !== undefined && booleanArg(ctx, skipBlanks)) ||
			(transpose !== undefined && booleanArg(ctx, transpose))
		) {
			return notSupported("PasteSpecial Operation, SkipBlanks or Transpose")
		}

		return this.pasteClip(ctx, kind === XL.pasteValues)
	}

	pasteClip(ctx: MacroNativeContext, values: boolean): MacroNativeResult {
		const clip = this.host.clip

		if (clip === undefined) {
			return hostError("Nothing was copied to paste")
		}

		return this.pasteFrom(ctx, clip, values)
	}

	// The copy clip at this range: its top-left cell, or filling the range when it is larger than a cell.
	pasteFrom(ctx: MacroNativeContext, clip: number, values: boolean): MacroNativeResult {
		const first = this.first

		return this.host.command(ctx, {
			type: "clipboard.paste",
			sheet: this.sheet,
			at: { row: first.startRow, col: first.startCol },
			clip,
			...(values ? { values: true } : {}),
			...(areaCells(first) > 1 ? { target: first } : {})
		})
	}

	private sort(ctx: MacroNativeContext, args: MacroArgs): MacroNativeResult {
		const area = this.first

		if (this.areas.length > 1) {
			return hostError("That command cannot be used on multiple selections")
		}

		if (areaCells(area) === 1) {
			return notSupported("Sort of a single cell")
		}

		if (args[8] !== undefined) {
			return notSupported("Sort OrderCustom")
		}

		const orientation = args[10] === undefined ? XL.topToBottom : longArg(ctx, args[10])
		const byRows = orientation !== XL.leftToRight
		const keys: { readonly index: number; readonly descending: boolean }[] = []

		for (const [keyAt, orderAt] of [
			[0, 1],
			[2, 4],
			[5, 6]
		] as const) {
			const key = args[keyAt]

			if (key === undefined) {
				continue
			}

			const keyCell = this.sortKey(ctx, key)
			// The session names a key by its column or row of the sheet.
			const index = byRows ? keyCell.col : keyCell.row
			const inside = byRows ? index >= area.startCol && index <= area.endCol : index >= area.startRow && index <= area.endRow
			const order = args[orderAt] === undefined ? XL.ascending : longArg(ctx, required(args, orderAt))

			if (!inside || (order !== XL.ascending && order !== XL.descending)) {
				return hostError("The sort reference is not valid")
			}

			keys.push({ index, descending: order === XL.descending })
		}

		if (keys.length === 0) {
			return hostError("The sort reference is not valid")
		}

		const header = args[7] === undefined ? XL.no : longArg(ctx, args[7])

		if (header === XL.guess) {
			return notSupported("Sort Header:=xlGuess")
		}

		const caseSensitive = args[9] !== undefined && booleanArg(ctx, args[9])

		this.host.copied = undefined

		return this.host.command(ctx, {
			type: "sort.apply",
			sheet: this.sheet,
			range: area,
			orientation: byRows ? "rows" : "cols",
			header: header === XL.yes,
			caseSensitive,
			keys
		})
	}

	private sortKey(ctx: MacroNativeContext, key: MacroValue): { readonly row: number; readonly col: number } {
		if (key instanceof Range) {
			if (key.sheet !== this.sheet) {
				return hostError("The sort reference is not valid")
			}

			return { row: key.first.startRow, col: key.first.startCol }
		}

		const ref = parseReference(ctx, textArg(ctx, key))

		if (ref === undefined || ref.sheet !== null) {
			return hostError("The sort reference is not valid")
		}

		const area = ref.areas[0]!

		return { row: area.startRow, col: area.startCol }
	}

	// Find(What, After, LookIn, LookAt, SearchOrder, SearchDirection, MatchCase, …): the first match after After (the
	// first cell by default), or Nothing. A one-cell range searches the whole sheet, as in Excel.
	private find(ctx: MacroNativeContext, args: MacroArgs): MacroNativeResult {
		const [what, after, lookIn, lookAt, order, direction, matchCase, , searchFormat] = args
		const text = textArg(ctx, required(args, 0))
		const look = lookIn === undefined ? XL.formulas : longArg(ctx, lookIn)

		if (what === undefined) {
			return raise(449)
		}

		// Kept for FindNext outside the heap ledger: Excel's own cap.
		if (text.length > FIND_CHARS) {
			return hostError("Find text too long")
		}

		if (look !== XL.formulas && look !== XL.values) {
			return notSupported("Find in comments")
		}

		if (order !== undefined && longArg(ctx, order) === XL.byColumns) {
			return notSupported("Find by columns")
		}

		if (searchFormat !== undefined && booleanArg(ctx, searchFormat)) {
			return notSupported("Find SearchFormat")
		}

		const from = after === undefined ? { row: this.first.startRow, col: this.first.startCol } : this.findCell(after)
		const spec: FindSpec = {
			sheet: this.sheet,
			within: this.areas.length === 1 && areaCells(this.first) === 1 ? undefined : this.areas,
			text,
			matchCase: matchCase !== undefined && booleanArg(ctx, matchCase),
			wholeCell: lookAt !== undefined && longArg(ctx, lookAt) === XL.whole,
			lookIn: look === XL.values ? "values" : "formulas",
			at: from
		}

		return this.runFind(ctx, spec, from, direction !== undefined && longArg(ctx, direction) === XL.previous ? "before" : "after")
	}

	private findCell(after: MacroValue): { readonly row: number; readonly col: number } {
		if (!(after instanceof Range) || after.sheet !== this.sheet) {
			return hostError("Find After must be a cell of this sheet")
		}

		return { row: after.first.startRow, col: after.first.startCol }
	}

	private findAgain(ctx: MacroNativeContext, after: MacroValue | undefined, start: "after" | "before"): MacroNativeResult {
		const spec = this.host.lastFind

		if (spec === undefined || spec.sheet !== this.sheet) {
			return hostError("FindNext without Find")
		}

		return this.runFind(ctx, spec, after === undefined ? spec.at : this.findCell(after), start)
	}

	private runFind(
		ctx: MacroNativeContext,
		spec: FindSpec,
		from: { readonly row: number; readonly col: number },
		start: "after" | "before"
	): MacroNativeResult {
		const host = this.host

		return host.query(
			ctx,
			{
				type: "find",
				sheet: spec.sheet,
				...(spec.within === undefined ? {} : { within: spec.within }),
				text: spec.text,
				matchCase: spec.matchCase,
				wholeCell: spec.wholeCell,
				lookIn: spec.lookIn,
				from,
				start,
				limit: 1
			},
			result => {
				const cells = (result as { cells?: unknown } | null)?.cells

				if (!(cells instanceof Uint32Array) || cells.length % 2 !== 0 || cells.length > 2) {
					return hostProtocolError("Invalid find reply")
				}

				host.lastFind = spec

				if (cells.length === 0) {
					return NOTHING
				}

				const row = cells[0]!
				const col = cells[1]!

				if (!inSheet(row, col)) {
					return hostProtocolError("Invalid find reply")
				}

				spec.at = { row, col }

				return this.derive(ctx, [cellArea(row, col)])
			}
		)
	}

	// Select and Activate: only on the active sheet (Excel's "Select method of Range class failed" otherwise). Activate of
	// a cell inside the selection keeps the selection and makes that cell the active one.
	private select(ctx: MacroNativeContext, activate: boolean): MacroNativeResult {
		const host = this.host
		const sheet = this.sheet

		if (sheet !== host.active) {
			return hostError("Select method of Range class failed")
		}

		const { startRow: row, startCol: col } = this.first
		const selected = activate && host.selection?.sheet === sheet ? host.selection.areas : []

		ctx.chargeSteps(selected.length)

		return host.select(ctx, sheet, { areas: selected.some(area => holds(area, row, col)) ? selected : this.areas, row, col })
	}

	// For Each: cells row by row in each area, or its rows or columns.
	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		const areas = this.areas
		const unit = this.unit
		let at = 0
		let row = 0
		let col = 0

		return {
			next: () => {
				const area = areas[at]

				if (area === undefined) {
					return undefined
				}

				let next: Area

				if (unit === "rows") {
					next = { startRow: area.startRow + row, endRow: area.startRow + row, startCol: area.startCol, endCol: area.endCol }
					row++

					if (row >= areaRows(area)) {
						row = 0
						at++
					}
				} else if (unit === "columns") {
					next = { startRow: area.startRow, endRow: area.endRow, startCol: area.startCol + col, endCol: area.startCol + col }
					col++

					if (col >= areaCols(area)) {
						col = 0
						at++
					}
				} else {
					next = cellArea(area.startRow + row, area.startCol + col)
					col++

					if (col >= areaCols(area)) {
						col = 0
						row++

						if (row >= areaRows(area)) {
							row = 0
							at++
						}
					}
				}

				return this.derive(ctx, [next])
			},
			visit: fn => {
				fn(this)
			}
		}
	}
}

class Areas extends ExcelObject {
	readonly className = "Areas"
	private readonly range: Range

	constructor(host: ExcelHost, range: Range) {
		super(host)
		this.range = range
	}

	protected override returnsRange(name: string): boolean {
		return AREAS_RANGES.has(name)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "count":
				noArgs(args)

				return numberValue(this.range.areas.length, "long")
			case "":
			case "item":
				return this.range.member(ctx, "areas", [required(bindArgs(args, names, ["index"]), 0)], undefined)
			default:
				return raise(438)
		}
	}

	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		let at = 0

		return {
			next: () => {
				const area = this.range.areas[at]

				if (area === undefined) {
					return undefined
				}

				at++

				return this.host.range(ctx, this.range.sheet, [area])
			},
			visit: fn => {
				fn(this)
			}
		}
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.range)
	}
}

// The index of the palette colour nearest to rgb (exact first).
function paletteIndex(rgb: number): number {
	let best = 1
	let bestDistance = Infinity

	for (let i = 0; i < EXCEL_PALETTE.length; i++) {
		const color = EXCEL_PALETTE[i]!
		const dr = ((color >> 16) & 0xff) - ((rgb >> 16) & 0xff)
		const dg = ((color >> 8) & 0xff) - ((rgb >> 8) & 0xff)
		const db = (color & 0xff) - (rgb & 0xff)
		const distance = dr * dr + dg * dg + db * db

		if (distance < bestDistance) {
			best = i + 1
			bestDistance = distance
		}
	}

	return best
}

function paletteColor(index: number): number {
	return EXCEL_PALETTE[index - 1] ?? hostError("Invalid ColorIndex")
}

class Font extends ExcelObject {
	readonly className = "Font"
	private readonly range: Range

	constructor(host: ExcelHost, range: Range) {
		super(host)
		this.range = range
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		const range = this.range

		noArgs(args)

		switch (name) {
			case "bold":
				return range.readStyle(ctx, style => style.bold, booleanValue)
			case "italic":
				return range.readStyle(ctx, style => style.italic, booleanValue)
			case "underline":
				return range.readStyle(
					ctx,
					style => (style.underline === null ? XL.none : (UNDERLINE.get(style.underline) ?? XL.none)),
					value => numberValue(value, "long")
				)
			case "size":
				return range.readStyle(
					ctx,
					style => style.size,
					value => numberValue(value, "double")
				)
			case "name":
				return range.readStyle(
					ctx,
					style => style.font,
					value => stringValue(value)
				)
			case "color":
				return range.readStyle(
					ctx,
					style => rgbToBgr(style.color),
					value => numberValue(value, "double")
				)
			case "colorindex":
				return range.readStyle(
					ctx,
					style => paletteIndex(style.color),
					value => numberValue(value, "long")
				)
			case "application":
				return this.host.application
			case "parent":
				return range
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		const range = this.range

		noArgs(args)

		switch (name) {
			case "bold":
				return range.format(ctx, { bold: booleanArg(ctx, value) })
			case "italic":
				return range.format(ctx, { italic: booleanArg(ctx, value) })
			case "underline": {
				if (value.type === "boolean") {
					return range.format(ctx, { underline: value.value ? "single" : null })
				}

				const code = longArg(ctx, value)
				const underline = code === XL.none ? null : UNDERLINE_OF.get(code)

				return underline === undefined
					? hostError("Unable to set the Underline property of the Font class")
					: range.format(ctx, { underline })
			}
			case "size": {
				const size = numberArg(ctx, value)

				return size >= 1 && size <= MAX_FONT_SIZE
					? range.format(ctx, { size })
					: hostError("Unable to set the Size property of the Font class")
			}
			case "name": {
				const font = textArg(ctx, value)

				return font.length > 0 && font.length <= FONT_NAME_CHARS
					? range.format(ctx, { font })
					: hostError("Unable to set the Name property of the Font class")
			}
			case "color":
				return range.format(ctx, { color: colorArg(ctx, value) })
			case "colorindex": {
				const index = longArg(ctx, value)

				// 0 is taken as automatic, as Excel does.
				return range.format(ctx, { color: index === XL.automatic || index === 0 ? null : paletteColor(index) })
			}
			default:
				return raise(438)
		}
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.range)
	}
}

class Interior extends ExcelObject {
	readonly className = "Interior"
	private readonly range: Range

	constructor(host: ExcelHost, range: Range) {
		super(host)
		this.range = range
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		const range = this.range

		noArgs(args)

		switch (name) {
			// No fill reads as white, as in Excel.
			case "color":
				return range.readStyle(
					ctx,
					style => rgbToBgr(style.fill ?? 0xffffff),
					value => numberValue(value, "double")
				)
			case "colorindex":
				return range.readStyle(
					ctx,
					style => (style.fill === null ? XL.none : paletteIndex(style.fill)),
					value => numberValue(value, "long")
				)
			case "pattern":
				return range.readStyle(
					ctx,
					style => (style.fill === null ? XL.none : XL.solid),
					value => numberValue(value, "long")
				)
			case "application":
				return this.host.application
			case "parent":
				return range
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		const range = this.range

		noArgs(args)

		switch (name) {
			case "color":
				return range.format(ctx, { fill: colorArg(ctx, value) })
			case "colorindex": {
				const index = longArg(ctx, value)

				// xlColorIndexNone, xlColorIndexAutomatic and 0 all leave the cells without a fill, as in Excel.
				return range.format(ctx, {
					fill: index === XL.none || index === XL.automatic || index === 0 ? null : paletteColor(index)
				})
			}
			case "pattern": {
				const pattern = longArg(ctx, value)

				if (pattern === XL.none) {
					return range.format(ctx, { fill: null })
				}

				return pattern === XL.solid ? EMPTY : notSupported("Interior.Pattern")
			}
			default:
				return raise(438)
		}
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.range)
	}
}

// WorksheetFunction.Name(args): the formula NAME(args) calculated by the engine through formulaPreview, with Ranges
// passed as references and everything else as literals. An error result or a refused formula is error 1004.
class WorksheetFunction extends ExcelObject {
	readonly className = "WorksheetFunction"

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		const host = this.host

		if (name === "application" || name === "parent") {
			return host.application
		}

		const fn = functionName(name)

		if (fn === undefined) {
			return raise(438)
		}

		let sheet: SheetId | undefined

		for (const arg of args) {
			if (arg instanceof Range) {
				if (sheet !== undefined && arg.sheet !== sheet) {
					return notSupported("WorksheetFunction over ranges of more than one sheet")
				}

				sheet = arg.sheet
			}
		}

		let length = fn.length + 3
		const parts: string[] = []

		for (const arg of args) {
			const text = argumentText(ctx, arg, MACRO_BRIDGE_LIMITS.previewFormulaChars - length)

			length += text.length + 1

			if (length > MACRO_BRIDGE_LIMITS.previewFormulaChars) {
				return terminate("hostBudget", BUDGET_MESSAGE)
			}

			parts.push(text)
		}

		const failed = (): MacroValue => hostError(`Unable to get the ${fn} property of the WorksheetFunction class`)

		return host.preview(
			ctx,
			sheet ?? host.requireActive(),
			`=${fn}(${parts.join(",")})`,
			"WorksheetFunction",
			(value, error) => (error ? failed() : previewValue(value, false)),
			failed
		)
	}
}

// A WorksheetFunction member as the worksheet function it names: letters, digits and underscores (a dot in the
// function's name, as in Percentile_Inc), upper-cased, and in the function catalogue; undefined for anything else.
function functionName(name: string): string | undefined {
	if (name.length === 0 || name.length > FUNCTION_NAME_CHARS) {
		return undefined
	}

	let text = ""

	for (let i = 0; i < name.length; i++) {
		const code = name.charCodeAt(i)

		if (code >= 0x61 && code <= 0x7a) {
			text += String.fromCharCode(code - 0x20)
		} else if (code >= 0x30 && code <= 0x39 && i > 0) {
			text += name[i]
		} else if (code === 0x5f && i > 0) {
			text += "."
		} else {
			return undefined
		}
	}

	return functionSupport(text) === undefined ? undefined : text
}

// An argument of WorksheetFunction as formula text: a Range as its absolute reference, a scalar as a literal, an
// array as an array constant. room bounds the text built before the caller's length check.
function argumentText(ctx: MacroNativeContext, value: MacroValue, room: number): string {
	if (value instanceof Range) {
		const parts = value.areas.map(area => a1Address(area, true, true))

		return parts.length === 1 ? parts[0]! : `(${parts.join(",")})`
	}

	switch (value.type) {
		case "missing":
			return ""
		case "array": {
			if (value.dims.length > 2) {
				return raise(13)
			}

			ctx.chargeSteps(value.data.length)

			const rows = value.dims.length === 2 ? value.dims[0]![1] - value.dims[0]![0] + 1 : 1
			const cols = value.dims.length === 2 ? value.dims[1]![1] - value.dims[1]![0] + 1 : value.data.length
			const lines: string[] = []
			let length = 2

			for (let r = 0; r < rows; r++) {
				const line: string[] = []

				for (let c = 0; c < cols; c++) {
					const element = value.dims.length === 2 ? writtenElement(value, r, c) : writtenElement(value, 0, c)

					if (element.type === "array" || element.type === "missing") {
						return raise(13)
					}

					const text = argumentText(ctx, element, room - length)

					length += text.length + 1

					if (length > room) {
						return terminate("hostBudget", BUDGET_MESSAGE)
					}

					line.push(text)
				}

				lines.push(line.join(","))
			}

			return `{${lines.join(";")}}`
		}
		case "number":
		case "date":
			return numberLiteral(value.value)
		case "boolean":
			return value.value ? "TRUE" : "FALSE"
		case "empty":
			return "0"
		case "string":
			if (value.value.length > room) {
				return terminate("hostBudget", BUDGET_MESSAGE)
			}

			ctx.chargeSteps(value.value.length)

			return stringLiteral(value.value)
		case "error":
			return ERROR_TEXTS.get(value.code) ?? raise(13)
		case "nothing":
			return raise(91)
		default:
			return raise(13)
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The model

export interface MacroExcelModel {
	// Host globals and built-ins of the Excel host, by lower-case name (MacroVmOptions.natives).
	readonly natives: ReadonlyMap<string, MacroNative>
	// Their names, for the compiler (MacroCompileOptions.globals).
	readonly globals: ReadonlySet<string>
	// MacroCompileOptions.intrinsics.
	readonly intrinsics: ReadonlyMap<string, MacroConstValue>
	// MacroVmOptions.documentObject: what a document module's `Me` stands for (its worksheet, or the Workbook).
	readonly documentObject: (module: MacroModuleCode) => MacroObjectValue | undefined
	// Before each run, after the client's beginRun: the run's init (selection, active sheet, Caller, file name).
	beginRun(init: MacroRunInit): void
}

// The globals that are members of the worksheet in a worksheet's document module (Excel binds them to Me there).
const SHEET_MODULE_GLOBALS: ReadonlySet<string> = new Set(["range", "cells", "rows", "columns", "evaluate", "calculate"])

// Global names that reach Application's members, and whether their arguments arrive as objects (Range(r1, r2),
// Union, Intersect) rather than as default values.
const APPLICATION_GLOBALS: readonly (readonly [name: string, objects: boolean])[] = [
	["activeworkbook", false],
	["thisworkbook", false],
	["workbooks", false],
	["activesheet", false],
	["activecell", false],
	["selection", false],
	["worksheets", false],
	["sheets", false],
	["range", true],
	["cells", false],
	["rows", false],
	["columns", false],
	["intersect", true],
	["union", true],
	["worksheetfunction", false],
	["calculate", false]
]

export function createMacroExcelModel(client: MacroBridgeClient): MacroExcelModel {
	const host = new ExcelHost(client)
	const application = host.application
	const natives = createMacroCommonNatives(client)

	natives.set("application", { call: () => application, objects: true })

	// In a worksheet's document module, Range, Cells, Rows, Columns and Evaluate are that sheet's (never the active
	// sheet's, which would write somewhere the code does not mean).
	const sheetModule = (ctx: MacroNativeContext): ExcelObject | undefined => {
		const module = ctx.module

		return module?.kind === "document" && !host.isWorkbookModule(module) ? host.documentObject(module) : undefined
	}

	for (const [name, objects] of APPLICATION_GLOBALS) {
		const sheetMember = SHEET_MODULE_GLOBALS.has(name)
		const call = (ctx: MacroNativeContext, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult => {
			const me = sheetMember ? sheetModule(ctx) : undefined

			return me === undefined ? application.member(ctx, name, args, names) : me.member(ctx, name, args, names)
		}

		// `Range("A1") = 5` in a sheet's module, whose members wait for the sheet list: the module's own Let.
		const assign: MacroNative["assign"] =
			sheetMember && SHEET_RANGES.has(name)
				? (ctx, args, names, value, set) => (sheetModule(ctx) ?? application).assign(ctx, name, args, names, value, set)
				: undefined

		natives.set(name, { call, ...(objects ? { objects } : {}), ...(assign === undefined ? {} : { assign }) })
	}

	// Evaluate("…") and [A1]: text only.
	natives.set("evaluate", {
		call: (ctx, args, names) => {
			const me = sheetModule(ctx)

			return me === undefined
				? host.evaluate(ctx, textArg(ctx, required(bindArgs(args, names, ["name"]), 0)))
				: me.member(ctx, "evaluate", args, names)
		}
	})

	return {
		natives,
		globals: new Set(natives.keys()),
		intrinsics: MACRO_EXCEL_INTRINSICS,
		documentObject: module => host.documentObject(module),
		beginRun: init => {
			host.beginRun(init)
		}
	}
}
