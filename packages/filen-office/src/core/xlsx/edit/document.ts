import { appendAll } from "../../arrays"
import type { MacroFacts } from "../../macros/types"
import type { ByteSource } from "../../opc/io"
import type { SheetLossyFeature } from "../../ods/convert/report"
import type { RawCellContent } from "hyperformula"
import { isSealedOfficeFile } from "../../encryption/index"
import { drain, sliceClock, type SliceClock, type Slicing } from "../../slicing"
import { encodeUtf8 } from "../../xml/index"
import { csvField, utf8Length } from "../../sheet/csv/csvParse"
import {
	CYCLE,
	engineOrdinaryFormula,
	FormulaEngine,
	HeldResult,
	previewFormula,
	UNPARSEABLE,
	type CellFacts,
	type EngineCell,
	type EngineName,
	type EngineSheet,
	type RecalculatedCell,
	type SpillSize
} from "../../sheet/formula/index"
import {
	NUMFMT_EN_US,
	NumFmtOutput,
	displayedNumber,
	formatNumberInto,
	formatTextInto,
	serialDate,
	showsPercent,
	type DateParts,
	type NumFmt,
	type NumFmtLocale,
	type NumFmtOptions
} from "../../sheet/numfmt/index"
import { ISO_1900, isoSerial, type DateBase } from "../../sheet/numfmt/date"
import {
	AxisFlag,
	CellFlag,
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	SHEET_TILE_TEXT,
	TILE_COLS,
	TILE_ROWS,
	tileText,
	type SheetAbortSignal,
	type SheetAxisLayout,
	type SheetCell,
	type SheetCellDetail,
	type SheetCommand,
	type SheetDocumentProperties,
	type SheetEncryption,
	type SheetFileKind,
	type SheetFileSharing,
	type SheetId,
	type SheetLayout,
	type SheetPane,
	type SheetSplit,
	type SheetProtectedAction,
	type SheetProtectionState,
	type SheetQueryRequest,
	type SheetQueryResult,
	type SheetRefusal,
	type SheetRange,
	type SheetRenderStyle,
	type SheetSaveResult,
	type SheetSessionSettings,
	type SheetSummary,
	type SheetViewOnlyReason,
	type SheetWorkbookProtection,
	type SheetWritability
} from "../../sheet/protocol"
import { NOTHING_HELD, type SheetChangeSink, type SheetEditStep, type SheetHeldBytes } from "../../sheet/registry"
import type { SheetCalcMode } from "./calculation"
import { SHEET_TRACE_LIMIT, type SheetTraceArea } from "../../sheet/audit/xlsx"
import type { AxisEdit } from "../../sheet/model/edits"
import { DEFAULT_DIGIT_PX, colWidthToPx, defaultColPx, defaultColWidth, pxToColWidth, rowHeightToPx } from "../../sheet/sizes/sizes"
import {
	absoluteCell,
	calledFunctions,
	deadReferences,
	engineArrayFormula,
	engineFormula,
	engineLacks,
	engineSpillFormula,
	formulaInputs,
	holdsBracket,
	holdsRelativeReference,
	holdsSheetSpan,
	readsSheet,
	legacyIntersections,
	MAX_ARRAY_CELLS,
	mayReturnArray,
	positionedNames,
	type RefArea,
	sameSheet,
	shownFormula,
	singleReference,
	wellFormedFormula
} from "../../sheet/refs/formulaRefs"
import { localizedInput } from "../../sheet/input/locale"
import { sheetFunction } from "../../sheet/functions/catalogue"
import { takesArray, takesOneValue } from "../../sheet/functions/valueArguments"
import { volatileFormula } from "../../sheet/functions/volatile"
import { SheetStyles } from "../../sheet/style/index"
import type { CellWrite, SheetStore } from "../model/store"
import { FormulaTable } from "../model/formulas"
import { readWorksheet } from "../read/worksheet"
import { readDimension } from "../write/sections"
import { parseCellRef } from "../write/text"
import { columnName } from "../../sheet/refs/cellRef"
import { SPILL_FUNCTION, TABLE_FUNCTION } from "../../sheet/functions/engineNames"
import { Inflate } from "fflate"
import {
	CARRIED,
	CellKind,
	ColFlag,
	FormulaFlag,
	FormulaKind,
	RowFlag,
	SLOT_BLOCK,
	rowRunAt,
	type XlsxDefinedName,
	type XlsxFont,
	type XlsxFormula,
	type XlsxFormulaTable,
	type XlsxProtectionHash,
	type XlsxSheetEntry,
	type XlsxSheetModel,
	type XlsxSheetView
} from "../model/types"
import { withRuns, type AxisRun } from "../../sheet/axisRuns"
import { XlsxReadError, decodeXstring, parseRange, type XlsxWorkbook } from "../read/index"
import { saveXlsx, seedImpliedStyles } from "../write/index"
import type { XlsxClip } from "./clipboard"
import { ClipSource } from "./clipSource"
import { KeptSizes, type SizedStep } from "../drawings/keepSizes"
import { readEntry } from "./cells"
import type { ChangeLog } from "../model/changes"
import { encodeXstring } from "../model/strings"
import { shiftRangeCells } from "../refs/axis"
import { RefRefused } from "../refs/catalogue"
import { intersects } from "../refs/moveRefs"
import { refState } from "../refs/state"
import { loadPivotRecords, pivotSnapshotAt } from "../pivot/directory"
import { CALLS_PIVOT } from "../../sheet/formula/functions/pivotData"
import { tableName, tablePart } from "../refs/tables"
import { resolveStructured, tableColumnNames, type SheetTable } from "../../ods/convert/structured"
import { ENGINE_SLICE, reportLogged } from "./format"
import { ABSENT, CellLog, cellKeyOf, cellState, emptyState, type CellState, type ShownResult, type SpillMarks } from "./history"
import { arrayRefs, legacyArrayAt, legacyArraysIn, rangeFinder, type LegacyArray } from "./legacyArrays"
import { namedRanges, type NamedRanges } from "./nameRanges"
import {
	dynamicArrayCm,
	ODS_DYNAMIC_ARRAYS,
	ODS_DYNAMIC_CM,
	ODS_UNSETTLED_CM,
	readDynamicArrays,
	type DynamicArrays,
	type MadeMetadata
} from "./spill"
import { ExternalAreas, externalValuesFormula, type ExternalBookValues } from "../../sheet/formula/externalValues"
import { readExternalLinks } from "../read/externalLinks"

export { encodeXstring } from "../model/strings"

// The xlsx session's document: the workbook model with what a session adds to it. It shows cells (their text
// through their number format, their look through the render style table), lays sheets out, keeps the formula
// engine in step with the cells, judges whether the file can be edited, and saves through the splice writer and
// its gate. Edits (cells.ts, format.ts, resize.ts, structure-basic.ts) change the model through it.

// The interning of render styles a session keeps (session.ts): equal looks share an index.
export interface RenderStyleInterner {
	intern(style: SheetRenderStyle): number
}

// One tile entry as the document fills it in; the session's builder takes it.
export interface TileEntrySink {
	add(row: number, col: number, text: string, input: string | null, style: number, flags: number): number
	repeat(entry: number, offset: number, char: string): void
	// A rich text's runs: where each starts in the entry's text (UTF-16) and its render style.
	runs(entry: number, starts: readonly number[], styles: readonly number[]): void
}

export interface XlsxDocumentOptions {
	readonly kind: SheetFileKind
	readonly settings?: SheetSessionSettings
	readonly writeUnlocked?: boolean
	// SheetOpenOptions.editSigned.
	readonly editSigned?: boolean
	readonly encryption?: SheetEncryption
	// What converting a legacy workbook to SpreadsheetML left out (SheetSessionOptions.legacyLosses).
	readonly legacyLosses?: readonly SheetLossyFeature[]
	// The package a converted workbook's macros are read from (SheetSessionOptions.macroPackage).
	readonly macroPackage?: ByteSource
	// The writer of the format a workbook not read from SpreadsheetML was (an OpenDocument spreadsheet).
	readonly writer?: XlsxFormatWriter
}

// A writer of the format the workbook was read from, in place of the SpreadsheetML writer.
export interface XlsxFormatWriter {
	// Why the workbook can never be written (known at open), null when it can.
	readonly viewOnly: SheetViewOnlyReason | null
	// Why an edit just made cannot be written (SheetSessionDocument.checkEdit), null when it can.
	// Before each edit runs (SheetSessionDocument.beginEdit).
	begin?(document: XlsxDocument, command: SheetCommand): void
	// A copy was made of cells as they are now (XlsxDocument.clip).
	copied?(document: XlsxDocument, clip: XlsxClip): void
	// The edit checked last was refused and undone (SheetSessionDocument.editUndone).
	refused?(document: XlsxDocument): void
	check?(document: XlsxDocument, touched: ReadonlyMap<SheetId, readonly SheetRange[]>, command: SheetCommand): SheetRefusal | null
	save(
		document: XlsxDocument,
		options: { readonly slicing?: Slicing; readonly signal?: SheetAbortSignal; readonly untouched: boolean }
	): Promise<
		| { readonly ok: true; readonly bytes: Uint8Array; readonly changedParts: readonly string[] }
		| { readonly ok: false; readonly message: string }
	>
}

const LEGACY_KINDS: ReadonlySet<SheetFileKind> = new Set(["xls", "xlt", "xlsb"])

// An Excel 97–2003 workbook (.xls, .xlt) or an Excel binary workbook (.xlsb), which a session opens from the .xlsx made
// of it.
export function isLegacyKind(kind: SheetFileKind): boolean {
	return LEGACY_KINDS.has(kind)
}

// What a rich text run may leave out of its cell's look (SheetRenderStyle.off).
const RUN_LOOK = ["bold", "italic", "strike", "underline", "script", "color"] as const

// What a formula the engine does not calculate shows when its file stored no result for it.
const NAME_ERROR = "#NAME?"
const REF_ERROR = "#REF!"

// A defined name's formula that is a LAMBDA ([MS-XLSX] 2.2.2: _xlfn.LAMBDA).
const LAMBDA_NAME = /^\s*(?:_xlfn\.)?LAMBDA\s*\(/i
const NO_CELLS: ReadonlySet<number> = new Set()
// calculateForView: how many passes it follows what reads a recalculated result through, and the work it does per
// stored cell of the workbook (cells and areas visited), before the whole workbook's engine is built instead.
const VIEW_PASSES = 32
const VIEW_WORK_PER_CELL = 8
// Formulas (and rows of an area) it reads between yields to a slice clock.
const VIEW_READ_PART = 512

// What a range among SpillMarks takes.
const LEFT_RANGE_BYTES = 64

// XlsxDocument.leftBehind: the ranges, each once (rangeKey), and what finds the one holding a cell (rangeFinder), made
// when next asked.
interface LeftBehind {
	readonly ranges: Map<string, SheetRange>
	find: ReturnType<typeof rangeFinder> | null
}

function keysWithin(keys: ReadonlySet<number> | undefined, range: SheetRange | undefined): Float64Array {
	return Float64Array.from(range === undefined ? (keys ?? []) : [...(keys ?? [])].filter(key => holdsKey(range, key)))
}

// What a cell shows, filled in by `show` (one scratch object: tiles show thousands of cells).
interface Shown {
	text: string
	input: string | null
	flags: number
	color: number
	repeatOffset: number
	repeatChar: string
}

function pad(value: number): string {
	return value < 10 ? `0${String(value)}` : String(value)
}

// Cells one part of a sliced write takes: about a few milliseconds of work.
const WRITE_SLICE = 2048

// Cells an engine build reads between yields to a slice clock.
const ENGINE_READ_PART = 4096
// Matrices found to be legacy blocks once calculated (settleArrays) before the engine is built again rather than given
// them.
const REBUILD_BLOCKS = 256

// Shown legacy formulas kept by stored text (shownFormulaText).
const LEGACY_SHOWN = 4096

// A defined name reading a range's one cell in the row or column of the formula using it.
const SINGLE_CALL = /_xlfn\.SINGLE\s*\(/i
// The functions a file stores for operators (@, A1#, a LAMBDA called in place), known to every workbook.
const KNOWN_OPERATORS = /^_xlfn\.(?:SINGLE|ANCHORARRAY|LAMBDA|LET)$/i

const dateScratch: DateParts = { year: 0, month: 0, day: 0, weekday: 0 }

// A serial under a date format as it is typed: the date, its time when it has one, the time alone on the epoch
// day; to the second. The number itself, in the file's syntax, where there is no such date.
export function typedSerial(serial: number, date1904: DateBase): string {
	if (!Number.isFinite(serial) || serial < 0 || serial >= 2_958_466) return String(serial)

	let day = Math.floor(serial)
	let seconds = Math.round((serial - day) * 86_400)

	if (seconds >= 86_400) {
		day++
		seconds -= 86_400
	}

	const time = `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}${seconds % 60 === 0 ? "" : `:${pad(seconds % 60)}`}`

	// In the 1904 system midnight on the epoch day stays the date: serial 0 is 1904-01-01 there.
	if (day === 0 && (date1904 !== true || seconds !== 0)) return time

	const parts = serialDate(day, date1904, dateScratch)
	const date = `${String(parts.year).padStart(4, "0")}-${pad(parts.month)}-${pad(parts.day)}`

	return seconds === 0 ? date : `${date} ${time}`
}

// A number under a percent format as it is typed, with its sign: a plain number of 1 or more typed there is read as that
// many percent. To 15 digits, as Excel keeps them. Null where the percentage has no plain digits to type; the number
// itself, below 1, is read back as it is.
function typedPercent(value: number): string | null {
	const scaled = Number((value * 100).toPrecision(15))

	if (!Number.isFinite(scaled)) return null
	if (!String(scaled).includes("e")) return String(scaled)

	return Math.abs(value) < 1 ? null : String(BigInt(scaled))
}

function hasHash(hash: XlsxProtectionHash): boolean {
	return (hash.hashValue !== undefined && hash.hashValue !== "") || (hash.legacy !== undefined && hash.legacy !== "")
}

// Read through a call: a signal's state changes while a save is awaited.
function aborted(signal: SheetAbortSignal | undefined): boolean {
	return signal?.aborted === true
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

// The rows a preview reads (one tile row), and the most of the part it inflates to find them.
const PREVIEW_ROWS = TILE_ROWS
const PREVIEW_MAX_BYTES = 4 * 1024 * 1024
// The largest CSV a sheet exports. The page holds the bytes and then the Blob it downloads as, two copies, so this
// keeps the peak near 1 GiB, the bound the reader puts on a whole package's inflated parts (zip limits) doubled. A few
// cells far apart (A1, XFD1, A1048576) would make a file of commas many GB long.
export const MAX_CSV_BYTES = 512 * 1024 * 1024
const CSV_TOO_LARGE: SheetRefusal = { reason: "tooLarge", detail: "csv" }
const PREVIEW_READ = 32 * 1024

export interface SheetPreview {
	readonly model: XlsxSheetModel
	// Rows it holds in full: PREVIEW_ROWS, or every row when the whole part was read.
	readonly rows: number
	readonly dimension: SheetRange | null
}

const LT = 0x3c
const GT = 0x3e
const QUOTE = 0x22
const APOSTROPHE = 0x27
const EQUALS = 0x3d

function isSpace(byte: number | undefined): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

function endsName(byte: number | undefined): boolean {
	return byte === undefined || isSpace(byte) || byte === GT || byte === 0x2f
}

// The start of a part as it is inflated, in one buffer that doubles as it fills, with where its <row> elements
// start: each push scans only what it added.
class PartPrefix {
	bytes = new Uint8Array(64 * 1024)
	size = 0
	readonly rows: number[] = []
	private scanned = 0

	push(chunk: Uint8Array): void {
		if (this.size + chunk.length > this.bytes.length) {
			const grown = new Uint8Array(Math.max(this.bytes.length * 2, this.size + chunk.length))

			grown.set(this.bytes.subarray(0, this.size))
			this.bytes = grown
		}

		this.bytes.set(chunk, this.size)
		this.size += chunk.length
		this.scan()
	}

	view(): Uint8Array {
		return this.bytes.subarray(0, this.size)
	}

	// Row starts up to the (PREVIEW_ROWS + 1)th; a name cut off at the end is read again after the next push.
	private scan(): void {
		const bytes = this.view()

		while (this.rows.length <= PREVIEW_ROWS) {
			const at = bytes.indexOf(LT, this.scanned)

			if (at < 0) {
				this.scanned = bytes.length

				return
			}

			let name = at + 1

			while (name < bytes.length && !endsName(bytes[name])) name++

			if (name >= bytes.length) {
				this.scanned = at

				return
			}

			const length = name - at - 1

			// "row" or "<prefix>:row".
			if (
				length >= 3 &&
				bytes[name - 3] === 0x72 &&
				bytes[name - 2] === 0x6f &&
				bytes[name - 1] === 0x77 &&
				(length === 3 || bytes[name - 4] === 0x3a)
			) {
				this.rows.push(at)
			}

			this.scanned = at + 1
		}
	}
}

// The 0-based index a <row> start tag gives (its r), or `previous` + 1 when it gives none it reads whole (as the
// sheet reader takes it).
function rowIndex(bytes: Uint8Array, start: number, previous: number): number {
	let i = start + 1

	while (i < bytes.length && !endsName(bytes[i])) i++

	while (i < bytes.length && bytes[i] !== GT) {
		const byte = bytes[i]

		if (byte === QUOTE || byte === APOSTROPHE) {
			const close = bytes.indexOf(byte, i + 1)

			if (close < 0) break

			i = close + 1

			continue
		}

		if (byte === 0x72 && isSpace(bytes[i - 1]) && (isSpace(bytes[i + 1]) || bytes[i + 1] === EQUALS)) {
			let j = i + 1

			while (isSpace(bytes[j])) j++

			if (bytes[j] !== EQUALS) break

			j++

			while (isSpace(bytes[j])) j++

			const quote = bytes[j]
			const close = quote === QUOTE || quote === APOSTROPHE ? bytes.indexOf(quote, j + 1) : -1

			if (close < 0) break

			let value = 0
			let k = j + 1

			while (k < close && isSpace(bytes[k])) k++
			while (k < close && (bytes[k] ?? 0) >= 0x30 && (bytes[k] ?? 0) <= 0x39 && value <= SHEET_MAX_ROWS)
				value = value * 10 + (bytes[k++] ?? 0) - 0x30
			while (k < close && isSpace(bytes[k])) k++

			return k === close && value >= 1 ? value - 1 : previous + 1
		}

		i++
	}

	return previous + 1
}

// The rows a preview cut at `rows[cut]` holds in full: those below the row left out, when the rows before it
// ascend (as the schema orders them); none when they do not.
function heldRows(bytes: Uint8Array, rows: readonly number[], cut: number): number {
	let previous = -1

	for (let k = 0; k < cut; k++) {
		const index = rowIndex(bytes, rows[k] ?? 0, previous)

		if (index <= previous) return 0

		previous = index
	}

	return Math.min(PREVIEW_ROWS, rowIndex(bytes, rows[cut] ?? 0, previous))
}

// The start of the part up to the (PREVIEW_ROWS + 1)th row (or its last row begun, which may be cut off), closed
// off as a worksheet, and the rows it holds in full.
function closedPrefix(bytes: Uint8Array, rows: readonly number[]): { readonly bytes: Uint8Array; readonly rows: number } | null {
	const index = Math.min(rows.length - 1, PREVIEW_ROWS)
	const cut = rows[index]

	if (cut === undefined) return null

	const text = decodeAscii(bytes, 0, Math.min(bytes.length, 4096))
	const root = /<([A-Za-z_][\w.-]*:)?(worksheet|chartsheet|dialogsheet|macrosheet)[\s>]/.exec(text)
	const data = indexOfAscii(bytes, "sheetData", cut)
	let open = data - 1

	while (open >= 0 && bytes[open] !== LT) open--

	if (root === null || data < 0 || open < 0) return null

	const tail = encodeUtf8(`</${decodeAscii(bytes, open + 1, data)}sheetData></${root[1] ?? ""}${root[2] ?? "worksheet"}>`)
	const out = new Uint8Array(cut + tail.length)

	out.set(bytes.subarray(0, cut), 0)
	out.set(tail, cut)

	return { bytes: out, rows: heldRows(bytes, rows, index) }
}

// The first `text` (ASCII) in bytes before `limit`, or -1.
function indexOfAscii(bytes: Uint8Array, text: string, limit: number): number {
	const first = text.charCodeAt(0)

	for (let at = bytes.indexOf(first); at >= 0 && at < limit; at = bytes.indexOf(first, at + 1)) {
		let i = 1

		while (i < text.length && bytes[at + i] === text.charCodeAt(i)) i++

		if (i === text.length) return at
	}

	return -1
}

function decodeAscii(bytes: Uint8Array, from: number, to: number): string {
	let text = ""

	for (let i = from; i < to; i++) text += String.fromCharCode(bytes[i] ?? 0)

	return text
}

// The tables of `before` that `after` lacks or holds in another shape, and those `after` adds (both as they are in
// each); `moved`: whether one of the rest stands elsewhere. A table only moved (rows or columns inserted or deleted
// beside it) is not reshaped: the engine moved what read it, but for one whose cells moved alone (`shifted`: some did).
function reshapedTables(
	before: readonly XlsxTableRange[],
	after: readonly XlsxTableRange[],
	shifted: boolean
): { reshaped: XlsxTableRange[]; moved: boolean } {
	const byName = new Map(after.map(table => [table.name, table]))
	const kept = new Set<string>()
	const reshaped: XlsxTableRange[] = []
	let moved = false

	for (const table of before) {
		const other = byName.get(table.name)
		const away = other !== undefined && (table.range.startRow !== other.range.startRow || table.range.startCol !== other.range.startCol)

		moved ||= away

		if (
			other !== undefined &&
			!(shifted && away) &&
			table.sheet === other.sheet &&
			table.range.endRow - table.range.startRow === other.range.endRow - other.range.startRow &&
			table.range.endCol - table.range.startCol === other.range.endCol - other.range.startCol &&
			table.headerRows === other.headerRows &&
			table.totalsRows === other.totalsRows &&
			table.columns.length === other.columns.length &&
			table.columns.every((column, at) => column === other.columns[at])
		)
			kept.add(table.name)
		else reshaped.push(table)
	}

	for (const table of after) if (!kept.has(table.name)) reshaped.push(table)

	return { reshaped, moved }
}

export interface XlsxTableRange {
	// Upper case.
	readonly name: string
	readonly sheet: SheetId
	readonly range: SheetRange
	readonly headerRows: number
	readonly totalsRows: number
	// Column names in order, as structured references name them.
	readonly columns: readonly string[]
	// The table part.
	readonly part: string
}

export class XlsxDocument {
	readonly workbook: XlsxWorkbook
	readonly kind: SheetFileKind
	readonly date1904: boolean
	// The date base serials count from: date1904, or a Strict workbook's 1900 date base (numfmt/date.ts).
	readonly dateBase: DateBase
	readonly styles: SheetStyles
	readonly encryption: SheetEncryption | undefined
	readonly writeUnlocked: boolean
	readonly editSigned: boolean
	readonly writer: XlsxFormatWriter | undefined
	// What converting a legacy workbook to SpreadsheetML left out; undefined when its converter does not say.
	readonly legacyLosses: readonly SheetLossyFeature[] | undefined
	// The package the macros are read from when it is not the workbook's own (a converted workbook's original).
	readonly macroPackage: ByteSource | undefined
	private ownSettings: SheetSessionSettings
	// Formula results the session shows that the file keeps none for, by sheet and cell (cellKeyOf).
	readonly shownResults = new Map<SheetId, Map<number, ShownResult>>()
	// The formula engine, once built, and the sheet each of its sheet indices is.
	engine: FormulaEngine | null = null
	engineSheets: SheetId[] = []
	// Counts dropEngine calls: a sliced build that saw one since it started is stale.
	private engineDrops = 0
	// The default font's widest digit in pixels, the unit of column widths (digitWidth.ts): the app measures it.
	digitPx = DEFAULT_DIGIT_PX
	// Why a sheet could not be read (it stays unparsed), by sheet.
	readonly failed = new Map<SheetId, XlsxReadError>()
	private readonly interner: RenderStyleInterner
	private numFmtOptions: NumFmtOptions
	private shownLocale: NumFmtLocale | undefined
	private readonly out = new NumFmtOutput()
	private readonly shown: Shown = { text: "", input: null, flags: 0, color: -1, repeatOffset: -1, repeatChar: "" }
	// Rich strings' runs by string, cell format and number format colour.
	private readonly richCache = new Map<string, { readonly starts: readonly number[]; readonly styles: readonly number[] }>()
	// Render style index by cell format and number format colour.
	private readonly renderIndex = new Map<number, number>()
	// The first rows of sheets still being parsed, shown until the parse ends (preview()).
	readonly previews = new Map<SheetId, SheetPreview>()
	// The latest copy (clipboard.ts): a paste of its text writes what its cells held.
	clip: XlsxClip | null = null
	// Where the cells of that copy are now.
	private clipSource: ClipSource | null = null
	private readonly keptSizes: KeptSizes
	nextClip = 1
	// The edit under way (beginEdit counts them), 0 while one is undone or redone.
	private moment = 0
	private edits = 0
	private closed = false

	constructor(workbook: XlsxWorkbook, interner: RenderStyleInterner, options: XlsxDocumentOptions) {
		this.workbook = workbook
		this.sourceSheetEnd = workbook.sheets.reduce((end, sheet) => Math.max(end, sheet.id + 1), 0)
		this.kind = options.kind
		this.date1904 = workbook.date1904
		// Strict SpreadsheetML and OpenDocument count 1900 dates without Excel's 1900-02-29.
		this.dateBase = (workbook.strict || workbook.format === "ods") && !workbook.date1904 ? ISO_1900 : workbook.date1904
		this.encryption = options.encryption
		this.writeUnlocked = options.writeUnlocked === true
		this.editSigned = options.editSigned === true
		this.writer = options.writer
		this.legacyLosses = options.legacyLosses
		this.macroPackage = options.macroPackage
		this.keptSizes = new KeptSizes(this)
		this.ownSettings = this.entrySettings(options.settings ?? {})
		this.shownLocale = options.settings?.locale?.numFmt
		this.interner = interner
		// A workbook without a styles part implies Excel's defaults: they come first, before any format an edit adds.
		seedImpliedStyles(workbook.styles)
		this.styles = new SheetStyles(workbook.styles, workbook.theme, { systemDates: workbook.format !== "ods" })
		this.numFmtOptions = this.formatOptions()
	}

	get settings(): SheetSessionSettings {
		return this.ownSettings
	}

	// New settings: the locale's separators show in every tile built from now on. Text dates and numbers in formulas
	// read in the locale, and TEXT writes in what the cells show: an engine built for another is dropped (built again
	// when next needed).
	set settings(settings: SheetSessionSettings) {
		const before = this.ownSettings.locale
		const after = settings.locale
		const shownBefore = this.shownLocale

		// The same locale handed back (settings merged into these) keeps the patterns entrySettings left out.
		if (after !== before) this.shownLocale = after?.numFmt
		this.ownSettings = this.entrySettings(settings)
		this.numFmtOptions = this.formatOptions()

		if (
			before?.dateOrder !== after?.dateOrder ||
			before?.decimal !== after?.decimal ||
			before?.group !== after?.group ||
			before?.indianGrouping !== after?.indianGrouping ||
			before?.currencies?.join("\u0000") !== after?.currencies?.join("\u0000") ||
			this.shownLocale !== shownBefore
		)
			this.dropEngine()
	}

	// An OpenDocument date style names its own pattern (SheetStyles shows no system short date there), so a date typed
	// in the locale's order keeps that order as its code: entries there read without the locale's patterns.
	private entrySettings(settings: SheetSessionSettings): SheetSessionSettings {
		const locale = settings.locale

		if (this.workbook.format !== "ods" || locale?.numFmt === undefined) return settings

		const { numFmt: _, ...separators } = locale

		return { ...settings, locale: separators }
	}

	// What numbers and dates show in: the app's NumFmtLocale, else en-US's with the locale's separators. Built once
	// per settings change; formatting a cell only reads it.
	get numFmtLocale(): NumFmtLocale | undefined {
		return this.numFmtOptions.locale
	}

	private formatOptions(): NumFmtOptions {
		const locale = this.ownSettings.locale
		const shown =
			this.shownLocale ?? (locale === undefined ? undefined : { ...NUMFMT_EN_US, decimal: locale.decimal, group: locale.group })

		return {
			date1904: this.dateBase,
			palette: this.styles.palette,
			...(shown !== undefined && { locale: shown }),
			...(this.workbook.localeFor !== undefined && { localeFor: this.workbook.localeFor, lcidSeparators: true }),
			...(this.workbook.standardPrecision !== undefined && { standardPrecision: this.workbook.standardPrecision }),
			...(this.workbook.format === "ods" && { signedDates: true })
		}
	}

	get encrypted(): "verified" | "unchecked" | undefined {
		return this.encryption?.integrity
	}

	isReady(sheet: SheetId): boolean {
		return this.model(sheet) !== null
	}

	// The engine is built for editing a workbook with formulas, and for showing results the file keeps none of (once:
	// calculateForView shows them without keeping one).
	needsPreparing(editing: boolean): boolean {
		return (
			this.engine === null &&
			this.allReady &&
			!this.closed &&
			(editing ? this.hasFormulas : !this.viewCalculated && this.hasMissingResults)
		)
	}

	// Whether an OpenDocument matrix may be a dynamic array or a legacy block (ODS_UNSETTLED_CM): the engine edits are
	// calculated with, built once, settles every one (settleArrays).
	get unsettled(): boolean {
		if (this.arraysSettled || this.workbook.format !== "ods" || !this.needsPreparing(true)) return false

		return this.workbook.sheets.some(entry => {
			const formulas = entry.model?.store.formulas

			for (let id = 0; id < (formulas?.length ?? 0); id++) if (formulas?.cellMetadata(id) === ODS_UNSETTLED_CM) return true

			return false
		})
	}

	private arraysSettled = false

	// `editing`: the engine is kept for the edits to come; else only the results open shows are calculated. `slicing`:
	// the build yields to the host between parts.
	async prepare(changes: SheetChangeSink, editing = true, slicing?: Slicing): Promise<void> {
		await this.loadTables()

		if (editing) await this.loadPivots()

		if (this.closed) return

		const clock = slicing === undefined ? undefined : sliceClock(slicing)

		if (!editing && (await this.calculateForView(changes, clock))) return

		if (slicing === undefined) this.buildEngine(changes)
		else await this.buildEngineSliced(changes, clock)
	}

	// Whether calculateForView showed what open calculates: viewing needs no engine since.
	private viewCalculated = false

	// Results the file lacks, or keeps that are calculated again on open: under calcPr fullCalcOnLoad (ECMA-376 Part 1
	// §18.2.2) every formula's, else a volatile formula's (SpreadsheetML) or what the OpenDocument reader marked.
	get hasMissingResults(): boolean {
		if (this.workbook.calc.fullCalcOnLoad && this.hasFormulas) return true

		const xlsx = this.workbook.format !== "ods"

		for (const entry of this.workbook.sheets) {
			const store = entry.model?.store as SheetStore | undefined

			for (const block of store?.blocks ?? []) {
				const formulas = block.formulas

				if (formulas === null) continue

				for (let k = 0; k < formulas.length; k++) if ((formulas[k] ?? -1) >= 0 && block.kinds[k] === CellKind.EMPTY) return true
			}

			if ((entry.model?.recalculate?.size ?? 0) > 0) return true

			// A shared formula's text is its master's: the children call what it calls.
			if (xlsx && store !== undefined)
				for (let id = 0; id < store.formulas.length; id++) if (volatileFormula(store.formulas.text(id))) return true
		}

		return false
	}

	get isClosed(): boolean {
		return this.closed
	}

	// --- Sheets ---

	entry(sheet: SheetId): XlsxSheetEntry | undefined {
		return this.workbook.sheet(sheet)
	}

	model(sheet: SheetId): XlsxSheetModel | null {
		return this.workbook.loaded(sheet)
	}

	store(sheet: SheetId): SheetStore | null {
		return (this.model(sheet)?.store as SheetStore | undefined) ?? null
	}

	summary(entry: XlsxSheetEntry): SheetSummary {
		const tab = entry.model?.tabColor ?? null
		const color = tab === null ? -1 : this.styles.color(tab)

		return {
			id: entry.id,
			name: entry.name,
			state: entry.state,
			kind: entry.kind,
			...(color >= 0 && { tabColor: color }),
			ready: entry.model !== null
		}
	}

	sheets(): SheetSummary[] {
		return this.workbook.sheets.map(entry => this.summary(entry))
	}

	activeSheet(): SheetId {
		const sheets = this.workbook.sheets
		const active = sheets[this.workbook.activeTab]

		if (active !== undefined && active.state === "visible") return active.id

		return (sheets.find(sheet => sheet.state === "visible") ?? sheets[0])?.id ?? 0
	}

	worksheets(): XlsxSheetEntry[] {
		return this.workbook.sheets.filter(sheet => sheet.kind === "worksheet")
	}

	// Parses a sheet; rejects with the XlsxReadError a sheet that cannot be read gives, at once when it was read
	// before (it is not inflated and parsed again). A sheet the workbook does not hold now (an edit took it away; an
	// undo or redo may bring it back) is no parse failure and is never remembered as one.
	async ready(sheet: SheetId, slicing?: Slicing, signal?: SheetAbortSignal): Promise<XlsxSheetModel> {
		if (this.workbook.sheet(sheet) === undefined) throw new XlsxReadError("missingPart", `No sheet ${sheet}`)

		const failure = this.failed.get(sheet)

		if (failure !== undefined) throw failure

		try {
			return await this.workbook.load(sheet, slicing, signal)
		} catch (error) {
			if (error instanceof XlsxReadError && error.code !== "aborted") this.failed.set(sheet, error)

			throw error
		}
	}

	// Every sheet, `first` first; each one ready is reported.
	async readyAll(
		first: SheetId,
		slicing: Slicing | undefined,
		onReady: (sheet: SheetId) => void,
		signal?: SheetAbortSignal
	): Promise<void> {
		await this.workbook.loadAll(
			first,
			slicing,
			model => onReady(model.id),
			(id, error) => {
				this.failed.set(id, error)
			},
			signal
		)
	}

	async readyAllSheets(slicing?: Slicing, signal?: SheetAbortSignal): Promise<void> {
		if (!this.allReady) await this.readyAll(this.activeSheet(), slicing, () => undefined, signal)
	}

	// Results shown for formulas the file keeps none for move with their cells; a deleted one goes, returned by its cell
	// (cellKeyOf) for the edit's undo (restoreShown). `band`: only the cells of these columns (an edit of rows) or rows
	// (of columns) move (cells inserted or deleted).
	shiftShown(sheet: SheetId, edit: AxisEdit & { readonly band?: CellBand }): ReadonlyMap<number, ShownResult> {
		if (this.clip?.sheet === sheet) this.clipSource?.shift(edit, this.moment)

		// What alone-held results read moves too: read again when next needed.
		this.aloneInputs.clear()

		const pending = this.pendingCalc.get(sheet)

		if (pending !== undefined && pending.size > 0) {
			const shifted = new Map<number, RecalculatedCell>()

			for (const [key, result] of pending) {
				const moved = shiftedKey(key, edit)

				if (moved >= 0) shifted.set(moved, result)
			}

			this.pendingCalc.set(sheet, shifted)
		}

		for (const marks of [this.writtenOver, this.shownSpills]) {
			const keys = marks.get(sheet)

			if (keys !== undefined) marks.set(sheet, new Set([...keys].map(key => shiftedKey(key, edit)).filter(key => key >= 0)))
		}

		const left = this.leftBehind.get(sheet)

		if (left !== undefined)
			this.setLeft(
				sheet,
				[...left.ranges.values()].flatMap(range => shiftRangeCells(range, edit))
			)

		this.filling.delete(sheet)

		const calculated = this.calculatedCells.get(sheet)

		if (calculated !== undefined && calculated.size > 0) {
			const shifted = new Map<number, CellState>()

			for (const [key, state] of calculated) {
				const moved = shiftedKey(key, edit)

				if (moved >= 0) shifted.set(moved, state)
				else this.calculatedDropped = true
			}

			// Dropped, what is recorded no longer decides anything: freed, and nothing more recorded (keepCalculated).
			if (this.calculatedDropped) this.calculatedCells.clear()
			else this.calculatedCells.set(sheet, shifted)
		}

		const alone = this.alone.get(sheet)

		if (alone !== undefined && alone.size > 0) {
			const shifted = new Set<number>()

			for (const key of alone) {
				const moved = shiftedKey(key, edit)

				if (moved >= 0) shifted.add(moved)
			}

			this.alone.set(sheet, shifted)
		}

		const results = this.shownResults.get(sheet)
		const deleted = new Map<number, ShownResult>()

		if (results === undefined || results.size === 0) return deleted

		const moved = new Map<number, ShownResult>()

		for (const [key, result] of results) {
			const next = shiftedKey(key, edit)

			if (next >= 0) moved.set(next, result)
			else deleted.set(key, result)
		}

		this.shownResults.set(sheet, moved)

		return deleted
	}

	// The results a deletion took (shiftShown), shown again once its cells are back.
	restoreShown(sheet: SheetId, deleted: ReadonlyMap<number, ShownResult>): void {
		if (deleted.size > 0) this.shownResults.set(sheet, new Map([...(this.shownResults.get(sheet) ?? []), ...deleted]))
	}

	// The first PREVIEW_ROWS rows of a sheet, read from the start of its part alone, before the whole part is
	// inflated and parsed: what the first tiles show while the parse goes on. The start of the part (up to the row
	// after them) is closed off and read by the sheet reader itself, so it shows as the parsed sheet will. Null
	// when that cannot be done (UTF-16, stored oddly, not reading): the parse is waited for.
	async preview(sheet: SheetId): Promise<boolean> {
		const entry = this.entry(sheet)
		const part =
			entry === undefined || entry.model !== null || this.workbook.format !== "xlsx" ? undefined : this.workbook.parts.get(entry.part)
		const zipEntry = part?.source ?? null

		if (entry === undefined || part === undefined || zipEntry === null) return false

		try {
			const zip = this.workbook.opc.zip
			const { dataOffset } = await zip.layout(zipEntry)
			const prefix = new PartPrefix()
			let complete = false
			const enough = (): boolean => prefix.size >= PREVIEW_MAX_BYTES || prefix.rows.length > PREVIEW_ROWS

			if (zipEntry.method === 0) {
				prefix.push(await zip.source.read(dataOffset, Math.min(zipEntry.compressedSize, PREVIEW_MAX_BYTES)))
				complete = zipEntry.compressedSize <= PREVIEW_MAX_BYTES
			} else if (zipEntry.method === 8) {
				const inflater = new Inflate((chunk, final) => {
					prefix.push(chunk)

					if (final) complete = true
				})

				for (let read = 0; read < zipEntry.compressedSize && !complete && !enough();) {
					const length = Math.min(PREVIEW_READ, zipEntry.compressedSize - read)

					read += length
					inflater.push(await zip.source.read(dataOffset + read - length, length), read >= zipEntry.compressedSize)
				}
			} else {
				return false
			}

			const bytes = prefix.view()

			if (bytes[0] === 0xff || bytes[0] === 0xfe || (bytes.length > 1 && bytes[1] === 0)) return false

			const cut = complete ? { bytes, rows: SHEET_MAX_ROWS } : closedPrefix(bytes, prefix.rows)

			// A preview that cannot answer the first tile row is none: the parse is waited for.
			if (cut === null || cut.rows < PREVIEW_ROWS) return false

			const relationships = await this.workbook.parts.relationships(part.name)
			const model = await readWorksheet(cut.bytes, {
				id: sheet,
				part: part.name,
				relationships,
				limits: this.workbook.limits,
				sharedStrings: this.workbook.sharedStrings.sourceLength,
				cellBudget: PREVIEW_MAX_BYTES,
				clock: undefined,
				signal: undefined
			})
			const dimension = model.sections.find(section => section.name === "dimension")

			if (entry.model !== null) return false

			this.previews.set(sheet, {
				model,
				rows: cut.rows,
				dimension: dimension === undefined ? null : readDimension(dimension.bytes)
			})

			return true
		} catch {
			return false
		}
	}

	dropPreview(sheet: SheetId): void {
		this.previews.delete(sheet)
	}

	// Whether a sheet's preview holds every cell of these tile rows.
	previewCovers(sheet: SheetId, tileRows: readonly number[]): boolean {
		const preview = this.model(sheet) === null ? this.previews.get(sheet) : undefined

		return preview !== undefined && tileRows.every(tileRow => (tileRow + 1) * TILE_ROWS <= preview.rows)
	}

	get allReady(): boolean {
		return this.workbook.sheets.every(sheet => sheet.model !== null)
	}

	// --- Protection ---

	protection(sheet: SheetId): SheetProtectionState | null {
		return this.protectionState(this.model(sheet))
	}

	private protectionState(model: XlsxSheetModel | null): SheetProtectionState | null {
		const protection = model?.protection ?? null

		if (protection === null) return null

		return {
			hasPassword: hasHash(protection.hash),
			allows: protection.allows,
			...(!this.styles.locked(0) && { defaultUnlocked: true })
		}
	}

	workbookProtection(): SheetWorkbookProtection | null {
		const protection = this.workbook.protection

		return protection === null
			? null
			: { structure: protection.structure, windows: protection.windows, hasPassword: hasHash(protection.hash) }
	}

	title(): string | undefined {
		return this.workbook.title
	}

	properties(): SheetDocumentProperties | undefined {
		return this.workbook.properties
	}

	macroFacts(): MacroFacts {
		return this.workbook.macroFacts
	}

	codeName(): string | undefined {
		return this.workbook.codeName
	}

	fileSharing(): SheetFileSharing | null {
		const sharing = this.workbook.fileSharing

		return sharing === null
			? null
			: {
					readOnlyRecommended: sharing.readOnlyRecommended,
					modifyPassword: hasHash(sharing.hash),
					...(sharing.userName !== undefined && { userName: sharing.userName })
				}
	}

	// A refusal when sheet protection forbids `action` on `sheet`.
	protects(sheet: SheetId, action: SheetProtectedAction): SheetRefusal | null {
		const protection = this.model(sheet)?.protection ?? null

		return protection === null || protection.allows.has(action) ? null : { reason: "protectedSheet", detail: action }
	}

	// What CELL reads of a cell besides its value: its number format, whether its format locks it, its alignment and
	// its column's width in characters.
	cellFacts(sheet: SheetId, row: number, col: number): CellFacts | null {
		const model = this.model(sheet)

		if (model === null) return null

		const slot = model.store.locate(row, col)
		const xf = slot < 0 ? this.startingStyle(model, row, col) : (model.store as SheetStore).style(slot)
		const range = model.cols.find(entry => col >= entry.first && col <= entry.last)
		const own = range === undefined ? Number.NaN : range.px !== undefined ? pxToColWidth(range.px, this.digitPx) : range.width

		return {
			format: this.styles.numFmtCode(xf),
			locked: this.styles.locked(xf),
			width: Number.isNaN(own) ? defaultColWidth(model.format, this.digitPx) : own,
			horizontal: this.styles.alignment(xf)?.horizontal
		}
	}

	// Whether a cell cannot be edited: its sheet is protected and its format locks it (§18.8.33). Of a sheet still being
	// parsed its preview says so, as its tiles do.
	locked(sheet: SheetId, row: number, col: number): boolean {
		const model = this.model(sheet) ?? this.previews.get(sheet)?.model ?? null

		if (model === null || model.protection === null) return false

		const slot = model.store.locate(row, col)

		return this.styles.locked(slot < 0 ? this.startingStyle(model, row, col) : (model.store as SheetStore).style(slot))
	}

	// --- Writability ---

	// What is known at open: legacy formats, signatures (unless the user chose to edit, which drops them) and the
	// author's sharing settings make it view-only; anything else waits for the proof.
	initialWritability(): SheetWritability {
		// An OpenDocument spreadsheet saves through its own writer, without which it is shown only.
		if (isLegacyKind(this.kind) || (this.workbook.format === "ods" && this.writer === undefined))
			return { state: "viewOnly", reason: "legacyFormat" }
		const refusal = this.writer?.viewOnly ?? null

		if (refusal !== null) return { state: "viewOnly", reason: refusal }
		if (this.workbook.signatures > 0 && !this.editSigned) return { state: "viewOnly", reason: "signed" }

		const sharing = this.fileSharing()

		if (sharing !== null && !this.writeUnlocked) {
			if (sharing.modifyPassword) return { state: "viewOnly", reason: "modifyPassword" }
			if (sharing.readOnlyRecommended) return { state: "viewOnly", reason: "readOnlyRecommended" }
		}

		return { state: "unproven" }
	}

	// The proof: every sheet read (an edit may move cells of any sheet, and formulas read every sheet). The save
	// gate checks each save on top: nothing the writer cannot hold is ever handed out.
	async prove(
		slicing: Slicing | undefined,
		signal: SheetAbortSignal | undefined,
		progress: (done: number, total: number) => void
	): Promise<SheetWritability> {
		const total = this.workbook.sheets.length
		let done = this.workbook.sheets.filter(sheet => sheet.model !== null).length

		progress(done, total)
		await this.readyAll(this.activeSheet(), slicing, () => progress(++done, total), signal)

		if (signal?.aborted === true || this.closed) return { state: "unproven" }

		for (const error of this.failed.values()) return { state: "viewOnly", reason: error.code === "tooLarge" ? "tooLarge" : "lossy" }

		if (!this.allReady) return { state: "unproven" }

		return { state: "writable" }
	}

	// --- Showing cells ---

	// The format a cell without one of its own starts from: its run's (a source's style-only block), else its row's (a
	// row formatted as a whole), else its column's, else the default.
	startingStyle(model: XlsxSheetModel, row: number, col: number): number {
		const store = model.store as SheetStore
		const block = store.blocks[store.blockOf(row)]
		const index = block === undefined ? -1 : block.rowIndex(row)

		const run = model.styleRuns?.styleAt(row, col) ?? -1

		if (run >= 0) return run

		if (block !== undefined && index >= 0 && ((block.rowFlags[index] ?? 0) & RowFlag.CUSTOM_FORMAT) !== 0) {
			const style = block.rowStyles[index] ?? -1

			if (style >= 0) return style
		}

		for (const range of model.cols) if (col >= range.first && col <= range.last && range.style >= 0) return range.style

		return 0
	}

	// The render style index of a cell format, with a number format's colour over its font's.
	render(xf: number, color: number): number {
		const key = xf * 0x1000001 + color + 1
		let index = this.renderIndex.get(key)

		if (index === undefined) {
			const base = this.styles.renderStyle(xf)

			index = this.interner.intern(color < 0 ? base : { ...base, color })
			this.renderIndex.set(key, index)
		}

		return index
	}

	// The runs of a rich shared string in a cell of format `xf`: each run's start in the shown text and its look, laid
	// over the cell's when drawn. In SpreadsheetML a run's properties are its whole font (§18.4.7): the cell's effects and
	// colour it lacks are off. An OpenDocument span takes from the cell what it does not set (ODF 1.3 Part 3 §16.2): only
	// those it turns off are. A number format's colour (`color`) shows in every run without one. Null for plain text.
	richRuns(index: number, xf: number, color: number): { readonly starts: readonly number[]; readonly styles: readonly number[] } | null {
		const strings = this.workbook.sharedStrings

		if (!strings.isRich(index)) return null

		const key = `${String(index)}:${String(xf)}:${String(color)}`
		const cached = this.richCache.get(key)

		if (cached !== undefined) return cached

		const runs = strings.runs(index)

		if (runs === null || runs.length === 0) return null

		const base = this.styles.renderStyle(xf)
		const cell: SheetRenderStyle = color < 0 ? base : { ...base, color }
		const starts: number[] = []
		const styles: number[] = []
		let offset = 0

		for (const run of runs) {
			starts.push(offset)
			styles.push(run.font === null ? this.interner.intern(cell) : this.interner.intern(this.withFont(cell, run.font, color >= 0)))
			offset += decodeXstring(run.text).length
		}

		const result = { starts, styles }

		if (this.richCache.size > 4096) this.richCache.clear()

		this.richCache.set(key, result)

		return result
	}

	private withFont(cell: SheetRenderStyle, font: XlsxFont, coloured: boolean): SheetRenderStyle {
		const {
			font: _font,
			size: _size,
			bold: _bold,
			italic: _italic,
			strike: _strike,
			underline: _underline,
			script: _script,
			color: _color,
			...rest
		} = cell
		const style: { -readonly [K in keyof SheetRenderStyle]: SheetRenderStyle[K] } = { ...rest }
		const theme = this.workbook.theme
		const name =
			font.scheme === "major" && theme !== null && theme.majorFont !== ""
				? theme.majorFont
				: font.scheme === "minor" && theme !== null && theme.minorFont !== ""
					? theme.minorFont
					: font.name

		if (name !== undefined && name !== "") style.font = name
		if (font.size !== undefined && font.size > 0) style.size = font.size
		if (font.bold === true) style.bold = true
		if (font.italic === true) style.italic = true
		if (font.strike === true) style.strike = true
		if (font.underline !== undefined && font.underline !== "none") style.underline = font.underline
		if (font.vertAlign === "superscript" || font.vertAlign === "subscript") style.script = font.vertAlign

		const rgb = this.styles.color(font.color)

		if (rgb >= 0 && font.color?.auto !== true) style.color = rgb

		const whole = this.workbook.format !== "ods"
		const off = RUN_LOOK.filter(
			key =>
				cell[key] !== undefined &&
				style[key] === undefined &&
				(whole || (key === "script" ? font.vertAlign : font[key]) !== undefined) &&
				!(coloured && key === "color")
		)

		if (off.length > 0) style.off = Object.fromEntries(off.map(key => [key, cell[key]]))

		return style
	}

	numFmt(xf: number): NumFmt {
		return this.styles.numFmt(xf)
	}

	// A number as cell format `xf` shows it, in the workbook's date system and locale.
	formatNumber(xf: number, value: number): string {
		return formatNumberInto(this.styles.numFmt(xf), value, this.out, this.numFmtOptions).text
	}

	// A stored cell's value as it shows (a formula's shown result): a number, true or false, an error's text, text
	// as `'text`; undefined when it shows none.
	shownValue(
		model: XlsxSheetModel,
		row: number,
		col: number,
		kind: CellKind,
		value: number,
		formula: number
	): RawCellContent | undefined {
		const shown = formula < 0 ? undefined : this.shownResults.get(model.id)?.get(cellKeyOf(row, col))

		if (formula < 0 || (kind !== CellKind.EMPTY && shown?.recalculated !== true)) {
			// An error's text as stored: the engine's form of it (storedResult) may be quoted to keep it from running.
			return kind === CellKind.ERROR ? model.store.strings.text(value) : this.storedResult(model, kind, value)
		}

		if (shown === undefined || shown.value === null) return undefined
		if (typeof shown.value === "string") return shown.error ? shown.value : `'${shown.value}`

		return shown.value
	}

	stringOf(model: XlsxSheetModel, kind: CellKind, value: number): string {
		return decodeXstring(kind === CellKind.SHARED_STRING ? this.workbook.sharedStrings.text(value) : model.store.strings.text(value))
	}

	// A cell's formula as the user reads and edits it (in the file's own syntax, without "="): one written before
	// dynamic arrays (neither an array formula nor a data table) with the @ Excel shows where it reads one value from
	// a range, so typed again it means the same.
	shownFormulaText(model: XlsxSheetModel, id: number, row: number, col: number): string {
		const text = this.formulaText(model, id, row, col)
		const kind = model.store.formulas.kind(id)

		if (kind === FormulaKind.ARRAY || kind === FormulaKind.DATA_TABLE) return shownFormula(text)

		const names = namedRanges(this.workbook)

		if (names !== this.legacyNames) {
			this.legacyShown.clear()
			this.legacyNames = names
		}

		const kept = this.legacyShown.get(text)

		if (kept !== undefined) return kept

		let scoped = false
		const shown = shownFormula(
			legacyIntersections(
				text,
				takesOneValue,
				this.knownFunction,
				(name, sheet) => {
					scoped ||= names.scoped && names.has(name)

					return names.many(name, sheet ?? this.sheetName(model))
				},
				takesArray
			)
		)

		// One reading a name that may differ by sheet is read again each time.
		if (!scoped) {
			if (this.legacyShown.size >= LEGACY_SHOWN) this.legacyShown.clear()

			this.legacyShown.set(text, shown)
		}

		return shown
	}

	// shownFormulaText's results by stored text (formulas repeat down a column), up to LEGACY_SHOWN of them, and the
	// defined names they were read with.
	private readonly legacyShown = new Map<string, string>()
	private legacyNames: NamedRanges | null = null

	private sheetName(model: XlsxSheetModel): string {
		return this.entry(model.id)?.name ?? ""
	}

	// Whether a name called in a formula is a function the workbook or Excel knows (a defined name, a LAMBDA's
	// parameter, a worksheet function) rather than an add-in's.
	private readonly knownFunction = (name: string): boolean => {
		if (/^_xlpm\./i.test(name) || sheetFunction(name) !== undefined || KNOWN_OPERATORS.test(name)) return true

		return namedRanges(this.workbook).has(name)
	}

	formulaText(model: XlsxSheetModel, id: number, row: number, col: number): string {
		const formulas = model.store.formulas

		return formulas.kind(id) === FormulaKind.SHARED_CHILD ? formulas.expanded(id, row, col) : formulas.text(id)
	}

	private showNumber(format: NumFmt, value: number, formula: boolean): void {
		const shown = this.shown
		const out = formatNumberInto(format, value, this.out, this.numFmtOptions)

		shown.text = out.text
		shown.color = out.color
		shown.repeatOffset = out.repeatOffset
		shown.repeatChar = out.repeatChar
		shown.flags |= CellFlag.NUMBER

		if (formula) return

		const percent = !format.isDate && showsPercent(format, value) ? typedPercent(value) : null

		if (percent !== null) shown.input = `${localizedInput(percent, this.ownSettings.locale)}%`
		// A number past a double types again as the error it is shown as.
		else if (!Number.isFinite(value)) shown.input = "#NUM!"
		// A serial no date or time is typed for is a number too.
		else shown.input = localizedInput(format.isDate ? typedSerial(value, this.dateBase) : String(value), this.ownSettings.locale)
	}

	// Text an OpenDocument cell holds that typed again would be no text (a number, a date, a formula): its entry
	// starts with an apostrophe, as LibreOffice shows it (an ODF cell has no quote-prefix flag to carry it). The
	// caller tests the format first, so an xlsx cell never reads its text for it.
	private quotedText(format: NumFmt, text: string): boolean {
		return text !== "" && readEntry(text, format.isText, this.dateBase).type !== "text"
	}

	private showText(format: NumFmt, text: string, formula: boolean, quoted: boolean, rich = false): void {
		const shown = this.shown

		// Rich text shows as stored (its runs' offsets index it), whatever the format's text section.
		if (rich) {
			shown.text = text

			if (!formula) shown.input = quoted ? `'${text}` : text

			return
		}

		const out = formatTextInto(format, text, this.out, this.numFmtOptions)

		shown.text = out.text
		shown.color = out.color
		shown.repeatOffset = out.repeatOffset
		shown.repeatChar = out.repeatChar

		if (!formula) shown.input = quoted ? `'${text}` : text
	}

	// What a cell shows: into `this.shown`.
	private show(model: XlsxSheetModel, row: number, col: number, kind: CellKind, value: number, xf: number, formula: number): Shown {
		const shown = this.shown

		shown.text = ""
		shown.input = null
		shown.flags = 0
		shown.color = -1
		shown.repeatOffset = -1
		shown.repeatChar = ""

		const format = this.styles.numFmt(xf)
		const hasFormula = formula >= 0

		if (format.isText) shown.flags |= CellFlag.TEXT_FORMAT

		if (hasFormula) {
			shown.flags |= CellFlag.FORMULA
			shown.input = localizedInput(`=${this.shownFormulaText(model, formula, row, col)}`, this.ownSettings.locale)

			// Array formulas and data tables calculate here; a formula the engine holds (a name or function it lacks) keeps
			// its stored result.
			if (this.alone.get(model.id)?.has(cellKeyOf(row, col)) === true) shown.flags |= CellFlag.CACHED

			if (kind === CellKind.EMPTY) {
				const result = this.shownResults.get(model.id)?.get(cellKeyOf(row, col))

				if (result !== undefined) this.showResult(format, result)

				return shown
			}

			const recalculated = this.shownResults.get(model.id)?.get(cellKeyOf(row, col))

			if (recalculated?.recalculated === true) {
				this.showResult(format, recalculated)

				return shown
			}
		}

		switch (kind) {
			case CellKind.NUMBER:
				this.showNumber(format, value, hasFormula)
				break
			case CellKind.SHARED_STRING:
			case CellKind.INLINE_STRING:
			case CellKind.FORMULA_STRING: {
				const text = this.stringOf(model, kind, value)

				this.showText(
					format,
					text,
					hasFormula,
					!hasFormula && (this.styles.quotePrefix(xf) || (this.workbook.format === "ods" && this.quotedText(format, text))),
					kind === CellKind.SHARED_STRING && this.workbook.sharedStrings.isRich(value)
				)
				break
			}
			case CellKind.BOOLEAN:
				shown.text = value !== 0 ? "TRUE" : "FALSE"
				shown.flags |= CellFlag.BOOLEAN
				break
			case CellKind.ERROR:
				shown.text = model.store.strings.text(value)
				shown.flags |= CellFlag.ERROR
				break
			case CellKind.DATE: {
				const text = model.store.strings.text(value)
				const serial = isoSerial(text, this.dateBase)

				if (Number.isNaN(serial)) shown.text = text
				else this.showNumber(format, serial, hasFormula)
				break
			}
		}

		return shown
	}

	private showResult(format: NumFmt, result: ShownResult): void {
		const shown = this.shown
		const value = result.value

		if (result.error) {
			shown.text = String(value)
			shown.flags |= CellFlag.ERROR
		} else if (typeof value === "number") {
			this.showNumber(format, value, true)
		} else if (typeof value === "boolean") {
			shown.text = value ? "TRUE" : "FALSE"
			shown.flags |= CellFlag.BOOLEAN
		} else if (typeof value === "string") {
			this.showText(format, value, true, false)
		}
	}

	// What a cell of a legacy array other than its first edits from: the array's formula, as Excel's formula bar shows
	// it in every cell of the array.
	private arrayInput(model: XlsxSheetModel, array: LegacyArray): string {
		return localizedInput(`=${this.shownFormulaText(model, array.id, array.ref.startRow, array.ref.startCol)}`, this.ownSettings.locale)
	}

	// A cell's text, what editing it starts from (null: its text), its render style and its flags.
	// What a cell the caller found in the store shows, and what editing it starts from (null when that is its text,
	// and for a protected sheet's hidden formula, flagged FORMULA_HIDDEN): no lookup, no render style. A search's read.
	shownAt(
		model: XlsxSheetModel,
		row: number,
		col: number,
		slot: number
	): { readonly text: string; readonly input: string | null; readonly flags: number } {
		const block = (model.store as SheetStore).blocks[Math.floor(slot / SLOT_BLOCK)]
		const at = slot % SLOT_BLOCK

		if (block === undefined) return { text: "", input: null, flags: 0 }

		const xf = block.styles[at] ?? 0
		const formula = block.formulas?.[at] ?? -1
		const shown = this.show(model, row, col, (block.kinds[at] ?? 0) as CellKind, block.values[at] ?? 0, xf, formula)
		let flags = shown.flags
		let input = shown.input

		if (model.protection !== null && formula >= 0 && this.styles.formulaHidden(xf)) {
			flags |= CellFlag.FORMULA_HIDDEN
			input = null
		}

		if (model.protection !== null && this.styles.protection(xf)?.hideAll === true)
			return { text: "", input: null, flags: flags | CellFlag.FORMULA_HIDDEN }

		return { text: shown.text, input: input === shown.text ? null : input, flags }
	}

	cellView(sheet: SheetId, row: number, col: number): { text: string; input: string | null; style: number; flags: number; xf: number } {
		const model = this.model(sheet)

		if (model === null) return { text: "", input: null, style: 0, flags: 0, xf: 0 }

		const store = model.store as SheetStore
		const slot = store.locate(row, col)
		const xf = slot < 0 ? this.startingStyle(model, row, col) : store.style(slot)
		const shown =
			slot < 0
				? this.show(model, row, col, CellKind.EMPTY, 0, xf, -1)
				: this.show(model, row, col, store.kind(slot), store.value(slot), xf, store.formula(slot))
		let flags = shown.flags
		let input = shown.input

		if (model.protection !== null) {
			if (this.styles.locked(xf)) flags |= CellFlag.LOCKED

			if ((flags & CellFlag.FORMULA) !== 0 && this.styles.formulaHidden(xf)) {
				flags |= CellFlag.FORMULA_HIDDEN
				input = null
			}

			if (this.styles.protection(xf)?.hideAll === true) {
				return { text: "", input: null, style: this.render(xf, -1), flags: flags | CellFlag.FORMULA_HIDDEN, xf }
			}
		}

		return { text: shown.text, input: input === shown.text ? null : input, style: this.render(xf, shown.color), flags, xf }
	}

	// The base entries of one tile: every cell the store holds there.
	fillTile(sheet: SheetId, tileRow: number, tileCol: number, sink: TileEntrySink): void {
		const model = this.model(sheet) ?? this.previews.get(sheet)?.model ?? null

		if (model === null) return

		const protectedSheet = model.protection !== null
		const store = model.store as SheetStore
		const firstRow = tileRow * TILE_ROWS
		const firstCol = tileCol * TILE_COLS
		const arrays = legacyArraysIn(model, {
			startRow: firstRow,
			startCol: firstCol,
			endRow: firstRow + TILE_ROWS - 1,
			endCol: firstCol + TILE_COLS - 1
		})
		// Each array's input, built once per tile: every non-first cell of the array shows the same one.
		const arrayInputs: (string | undefined)[] = []

		store.forEachCell(
			{ startRow: firstRow, startCol: firstCol, endRow: firstRow + TILE_ROWS - 1, endCol: firstCol + TILE_COLS - 1 },
			(row, col, slot) => {
				const block = store.blocks[Math.floor(slot / SLOT_BLOCK)]
				const at = slot % SLOT_BLOCK

				if (block === undefined) return

				const xf = block.styles[at] ?? 0
				const formula = block.formulas?.[at] ?? -1
				const shown = this.show(model, row, col, (block.kinds[at] ?? 0) as CellKind, block.values[at] ?? 0, xf, formula)
				let flags = shown.flags
				let input = shown.input

				if (formula < 0 && arrays.length > 0) {
					const index = arrays.findIndex(
						candidate =>
							row >= candidate.ref.startRow &&
							row <= candidate.ref.endRow &&
							col >= candidate.ref.startCol &&
							col <= candidate.ref.endCol
					)
					const array = arrays[index]

					if (array !== undefined) {
						flags |= CellFlag.FORMULA
						input = arrayInputs[index] ??= this.arrayInput(model, array)
					}
				}

				let hidden = false

				if (protectedSheet) {
					if (this.styles.locked(xf)) flags |= CellFlag.LOCKED

					if ((flags & CellFlag.FORMULA) !== 0 && this.styles.formulaHidden(xf)) {
						flags |= CellFlag.FORMULA_HIDDEN
						input = null
					}

					hidden = this.styles.protection(xf)?.hideAll === true
				}

				if (hidden) {
					sink.add(row, col, "", null, this.render(xf, -1), flags | CellFlag.FORMULA_HIDDEN)

					return
				}

				let text = shown.text
				let own = input === text ? null : input

				// No tile carries more of a text than a cell paints: the cell query gives the whole input.
				if (text.length > SHEET_TILE_TEXT || (own?.length ?? 0) > SHEET_TILE_TEXT) {
					flags |= CellFlag.CLIPPED
					text = tileText(text)
					own = own === null ? null : tileText(own)
				}

				const repeats = shown.repeatOffset >= 0 && shown.repeatOffset <= text.length

				if (repeats) flags |= CellFlag.REPEAT

				const kind = (block.kinds[at] ?? 0) as CellKind
				const runs = kind === CellKind.SHARED_STRING && formula < 0 ? this.richRuns(block.values[at] ?? 0, xf, shown.color) : null

				if (runs !== null) flags |= CellFlag.RICH

				const entry = sink.add(row, col, text, own, this.render(xf, shown.color), flags)

				if (runs !== null) {
					if (text.length === shown.text.length) {
						sink.runs(entry, runs.starts, runs.styles)
					} else {
						const kept = runs.starts.filter(start => start < text.length).length

						sink.runs(entry, runs.starts.slice(0, kept), runs.styles.slice(0, kept))
					}
				}

				if (repeats) sink.repeat(entry, shown.repeatOffset, shown.repeatChar)
			}
		)

		// Empty cells formatted in runs the store does not hold: their look, no text.
		model.styleRuns?.forEach(
			{ startRow: firstRow, startCol: firstCol, endRow: firstRow + TILE_ROWS - 1, endCol: firstCol + TILE_COLS - 1 },
			(startRow, startCol, endRow, endCol, xf) => {
				const style = this.render(xf, -1)
				const flags = protectedSheet && this.styles.locked(xf) ? CellFlag.LOCKED : 0

				for (let row = startRow; row <= endRow; row++) {
					for (let col = startCol; col <= endCol; col++)
						if (store.locate(row, col) < 0) sink.add(row, col, "", null, style, flags)
				}
			}
		)
	}

	// --- Layout ---

	layout(sheet: SheetId): Omit<SheetLayout, "version" | "extensions"> {
		const preview = this.model(sheet) === null ? this.previews.get(sheet) : undefined
		const model = this.model(sheet) ?? preview?.model ?? null

		if (model === null) throw new Error(`Sheet ${String(sheet)} is not ready`)

		const store = model.store as SheetStore
		const lastRun = model.rowRuns?.[model.rowRuns.length - 1]
		let rowCount = Math.max(store.rowExtent, model.styleRuns?.rowExtent ?? 0, lastRun === undefined ? 0 : lastRun.last + 1)
		let colCount = Math.max(store.colExtent, model.styleRuns?.colExtent ?? 0)
		const merges = model.merges

		for (let i = 0; i + 3 < merges.length; i += 4) {
			rowCount = Math.max(rowCount, (merges[i + 2] ?? 0) + 1)
			colCount = Math.max(colCount, (merges[i + 3] ?? 0) + 1)
		}

		// A preview stands for the whole sheet: its dimension says how far it reaches.
		if (preview?.dimension !== null && preview?.dimension !== undefined) {
			rowCount = Math.max(rowCount, preview.dimension.endRow + 1)
			colCount = Math.max(colCount, preview.dimension.endCol + 1)
		}

		const view = model.view
		const frozen = view.frozen

		return {
			sheet,
			rowCount: Math.min(rowCount, SHEET_MAX_ROWS),
			colCount: Math.min(colCount, SHEET_MAX_COLS),
			...this.axesOf(model),
			merges: merges.slice(),
			pane: frozen === null ? null : layoutPane(view, frozen),
			split: frozen === null && view.split !== undefined ? layoutSplit(view, view.split) : null,
			selection: { activeRow: view.activeRow, activeCol: view.activeCol, ranges: view.selection },
			zoom: view.zoom,
			gridLines: view.gridLines,
			headings: view.headings,
			rightToLeft: view.rightToLeft,
			// The model shown (a preview's while the sheet is parsed), as its tiles flag locked cells.
			protection: this.protectionState(model),
			...(model.summaryAbove === true && { summaryAbove: true }),
			...(model.summaryLeft === true && { summaryLeft: true })
		}
	}

	// A ready sheet's rows (those up to `lastRow` at least) and columns as its layout gives them.
	axisLayouts(sheet: SheetId, lastRow?: number): Pick<SheetLayout, "rows" | "cols"> {
		const model = this.model(sheet)

		if (model === null) throw new Error(`Sheet ${String(sheet)} is not ready`)

		return this.axesOf(model, lastRow)
	}

	private axesOf(model: XlsxSheetModel, lastRow = SHEET_MAX_ROWS): Pick<SheetLayout, "rows" | "cols"> {
		const store = model.store as SheetStore
		const format = model.format
		const protectedSheet = model.protection !== null
		const defaultRow = rowHeightToPx(format.defaultRowHeight)
		const rowIndices: number[] = []
		const rowSizes: number[] = []
		const rowStyles: number[] = []
		const rowFlags: number[] = []
		// Runs of alike adjacent store rows (ascending), and the one being grown, kept in scalars (runCount 0 = none)
		// so a row that starts no run allocates nothing.
		const storeRuns: AxisRun[] = []
		let runFirst = 0
		let runCount = 0
		let runSize = 0
		let runStyle = 0
		let runFlags = 0
		const flushRow = (): void => {
			if (runCount === 0) return

			if (runCount > 1) storeRuns.push({ first: runFirst, count: runCount, size: runSize, style: runStyle, flags: runFlags })
			else {
				rowIndices.push(runFirst)
				rowSizes.push(runSize)
				rowStyles.push(runStyle)
				rowFlags.push(runFlags)
			}

			runCount = 0
		}

		for (const block of store.blocks) {
			if (block.firstRow > lastRow) break

			for (let i = 0; i < block.rowCount; i++) {
				const own = block.rowFlags[i] ?? 0
				const height = block.rowHeights[i] ?? Number.NaN
				const size = Number.isNaN(height) ? defaultRow : rowHeightToPx(height)
				const styled = (own & RowFlag.CUSTOM_FORMAT) !== 0 && (block.rowStyles[i] ?? -1) >= 0
				let flags = 0

				if ((own & RowFlag.HIDDEN) !== 0) flags |= AxisFlag.HIDDEN
				if ((own & RowFlag.CUSTOM_HEIGHT) !== 0) flags |= AxisFlag.CUSTOM
				if ((own & RowFlag.COLLAPSED) !== 0) flags |= AxisFlag.COLLAPSED

				flags |= ((own & RowFlag.OUTLINE_MASK) >> RowFlag.OUTLINE_SHIFT) << AxisFlag.OUTLINE_SHIFT

				if (styled) {
					flags |= AxisFlag.STYLED

					if (this.styles.numFmt(block.rowStyles[i] ?? 0).isText) flags |= AxisFlag.TEXT_FORMAT
					if (protectedSheet && !this.styles.locked(block.rowStyles[i] ?? 0)) flags |= AxisFlag.UNLOCKED
				}

				if (flags === 0 && size === defaultRow) continue

				const row = block.firstRow + (block.rows[i] ?? 0)
				const style = styled ? this.render(block.rowStyles[i] ?? 0, -1) : 0

				// The row after the last one, alike: one entry for both (a run), so a sheet giving every row its
				// height costs an entry per change of height, not per row, in each layout sent.
				if (runCount > 0 && row === runFirst + runCount && size === runSize && style === runStyle && flags === runFlags) {
					runCount++

					continue
				}

				flushRow()
				runFirst = row
				runCount = 1
				runSize = size
				runStyle = style
				runFlags = flags
			}
		}

		flushRow()

		// Rows the store does not hold (an OpenDocument sheet's runs of hidden or resized rows): an entry each.
		const rowRuns: AxisRun[] = []

		for (const run of model.rowRuns ?? []) {
			const size = Number.isNaN(run.heightPt) ? defaultRow : rowHeightToPx(run.heightPt)
			let flags = 0

			if ((run.flags & RowFlag.HIDDEN) !== 0) flags |= AxisFlag.HIDDEN
			if ((run.flags & RowFlag.CUSTOM_HEIGHT) !== 0) flags |= AxisFlag.CUSTOM
			if ((run.flags & RowFlag.COLLAPSED) !== 0) flags |= AxisFlag.COLLAPSED

			flags |= ((run.flags & RowFlag.OUTLINE_MASK) >> RowFlag.OUTLINE_SHIFT) << AxisFlag.OUTLINE_SHIFT

			if (flags === 0 && size === defaultRow) continue

			rowRuns.push({ first: run.first, count: run.last - run.first + 1, size, style: 0, flags })
		}

		const defaultCol = format.defaultColPx ?? defaultColPx(format, this.digitPx)
		const colIndices: number[] = []
		const colSizes: number[] = []
		const colStyles: number[] = []
		const colFlags: number[] = []

		for (const range of model.cols) {
			const size = range.px ?? (Number.isNaN(range.width) ? defaultCol : colWidthToPx(range.width, this.digitPx))
			let flags = 0

			if ((range.flags & ColFlag.HIDDEN) !== 0) flags |= AxisFlag.HIDDEN
			if ((range.flags & ColFlag.CUSTOM_WIDTH) !== 0) flags |= AxisFlag.CUSTOM
			if ((range.flags & ColFlag.COLLAPSED) !== 0) flags |= AxisFlag.COLLAPSED

			flags |= ((range.flags & ColFlag.OUTLINE_MASK) >> ColFlag.OUTLINE_SHIFT) << AxisFlag.OUTLINE_SHIFT

			if (range.style > 0) {
				flags |= AxisFlag.STYLED

				if (this.styles.numFmt(range.style).isText) flags |= AxisFlag.TEXT_FORMAT
				if (protectedSheet && !this.styles.locked(range.style)) flags |= AxisFlag.UNLOCKED
			}

			if (flags === 0 && size === defaultCol) continue

			const style = range.style > 0 ? this.render(range.style, -1) : 0

			for (let col = range.first; col <= Math.min(range.last, SHEET_MAX_COLS - 1); col++) {
				colIndices.push(col)
				colSizes.push(size)
				colStyles.push(style)
				colFlags.push(flags)
			}
		}

		return {
			rows: withRuns(defaultRow, rowIndices, rowSizes, rowStyles, rowFlags, mergeRuns(storeRuns, rowRuns)),
			cols: axisLayout(defaultCol, colIndices, colSizes, colStyles, colFlags)
		}
	}

	// --- Writing cells ---

	state(sheet: SheetId, row: number, col: number): CellState {
		const model = this.model(sheet)

		return model === null ? ABSENT : cellState(model.store, row, col, this.shownResults.get(sheet)?.get(cellKeyOf(row, col)))
	}

	// Reads what cells an edit is about to write hold (state), telling what a dynamic array spilled there (CellState.spilled)
	// from a value of the cell's own (CellState.own). Only where results wait for Calculate Now: anywhere else the edit's log
	// has what became of the array, and its undo puts that back with the cell. `over`: the edit writes a value there, not a
	// format alone.
	statesBefore(sheet: SheetId): (row: number, col: number, over?: boolean) => CellState {
		const engine = this.engine
		const index = this.engineIndex(sheet)
		const store = (this.model(sheet)?.store as SheetStore | undefined) ?? null

		if (!this.holdsResults || store === null) return (row, col) => this.state(sheet, row, col)

		const anchorOf = this.fillingCells(sheet)
		const written = this.writtenOver.get(sheet) ?? new Set<number>()

		this.writtenOver.set(sheet, written)

		return (row, col, over = true) => {
			const state = this.state(sheet, row, col)

			if (this.spillsAt(store, store.locate(row, col), row, col)) {
				const own = this.ownWithin(sheet, store.formulas.ref(state.formula))

				return own.length === 0 ? state : { ...state, own }
			}

			const anchor = anchorOf(row, col)
			const covered = anchor !== null && this.spillsAt(store, store.locate(anchor.row, anchor.col), anchor.row, anchor.col)
			const key = cellKeyOf(row, col)

			if (!covered && !this.inLeft(sheet, row, col)) return state

			const own = written.has(key)

			if (over) written.add(key)
			if (state.kind === CellKind.EMPTY || state.formula >= 0) return state
			if (own) return { ...state, own: [key] }

			return covered && engine?.keepsSpilled(index, anchor, row, col) !== true ? state : { ...state, spilled: this.calculations }
		}
	}

	// The cells written over what a dynamic array spills there that Calculate Now has yet to calculate, by sheet
	// (cellKeyOf): what they hold is their own, though it be the value spilled there.
	private readonly writtenOver = new Map<SheetId, Set<number>>()
	// Under manual calculation, the ranges of the dynamic arrays gone from their cells or given again since Calculate Now,
	// by sheet: a cell of one not written since still shows what was spilled there (showsLeft).
	private readonly leftBehind = new Map<SheetId, LeftBehind>()
	// Under manual calculation, the cells an undo put back showing what an array spilled there before, which it does not
	// until it calculates again, by sheet (cellKeyOf): the engine that has it blocked is given them empty (showsLeft).
	private readonly shownSpills = new Map<SheetId, Set<number>>()

	// The cells of an array's range that hold what was written over what it spills there (writtenOver).
	private ownWithin(sheet: SheetId, range: SheetRange | null): number[] {
		const written = this.writtenOver.get(sheet)

		if (written === undefined || range === null) return []

		const own: number[] = []
		const add = (key: number): void => {
			if (
				key !== cellKeyOf(range.startRow, range.startCol) &&
				holdsContent(this.state(sheet, Math.floor(key / SHEET_MAX_COLS), key % SHEET_MAX_COLS))
			)
				own.push(key)
		}

		// The fewer of the two.
		if ((range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1) > written.size) {
			for (const key of written) if (holdsKey(range, key)) add(key)

			return own
		}

		for (let row = range.startRow; row <= range.endRow; row++)
			for (let key = cellKeyOf(row, range.startCol); key <= cellKeyOf(row, range.endCol); key++) if (written.has(key)) add(key)

		return own
	}

	private setLeft(sheet: SheetId, ranges: readonly SheetRange[]): void {
		if (ranges.length === 0) this.leftBehind.delete(sheet)
		else this.leftBehind.set(sheet, { ranges: new Map(ranges.map(range => [rangeKey(range), range])), find: null })
	}

	private inLeft(sheet: SheetId, row: number, col: number): boolean {
		const left = this.leftBehind.get(sheet)

		return left !== undefined && (left.find ??= rangeFinder([...left.ranges.values()]))(row, col) !== null
	}

	// Whether a cell no array fills shows what one spilled there (leftBehind).
	private leftAt(sheet: SheetId, row: number, col: number): boolean {
		return this.inLeft(sheet, row, col) && this.showsSpilled(sheet, row, col)
	}

	// Whether a cell was written over what an array spilled there (writtenOver).
	writtenAt(sheet: SheetId, row: number, col: number): boolean {
		return this.writtenOver.get(sheet)?.has(cellKeyOf(row, col)) === true
	}

	// Whether a cell holds a value not written over what an array spilled.
	private showsSpilled(sheet: SheetId, row: number, col: number): boolean {
		if (this.writtenAt(sheet, row, col)) return false

		const { kind, formula } = this.state(sheet, row, col)

		return kind !== CellKind.EMPTY && formula < 0
	}

	// Whether a cell shows until Calculate Now what no array spills there any more, or does not yet again (shownSpills).
	private showsLeft(sheet: SheetId, row: number, col: number): boolean {
		return this.shownSpills.get(sheet)?.has(cellKeyOf(row, col)) === true
			? this.showsSpilled(sheet, row, col)
			: this.leftAt(sheet, row, col) && this.fillingCells(sheet)(row, col) === null
	}

	// Notes a dynamic array about to go from its cell, or be given again there, under manual calculation (leftBehind).
	leaveArray(sheet: SheetId, ref: SheetRange | null): void {
		if (!this.manualCalc || ref === null || (ref.endRow === ref.startRow && ref.endCol === ref.startCol)) return

		const left = this.leftBehind.get(sheet) ?? { ranges: new Map<string, SheetRange>(), find: null }
		const key = rangeKey(ref)

		this.leftBehind.set(sheet, left)

		if (!left.ranges.has(key)) {
			left.ranges.set(key, { ...ref })
			left.find = null
		}

		// What its own cell holds next is no value it spilled.
		this.writtenOver.set(sheet, (this.writtenOver.get(sheet) ?? new Set()).add(cellKeyOf(ref.startRow, ref.startCol)))
	}

	// What dynamic arrays spilled and was written over there or left behind, for a sheet whose cells an undo puts back as
	// they are now (restoreSpillMarks). `within`: of these cells alone.
	spillMarks(sheet: SheetId, within?: SheetRange): SpillMarks {
		const written = keysWithin(this.writtenOver.get(sheet), within)
		const shown = keysWithin(this.shownSpills.get(sheet), within)
		const all = [...(this.leftBehind.get(sheet)?.ranges.values() ?? [])]
		const left = within === undefined ? all : all.filter(range => intersects(range, within))

		return { written, left, shown, bytes: written.byteLength + shown.byteLength + left.length * LEFT_RANGE_BYTES }
	}

	restoreSpillMarks(sheet: SheetId, { written, left, shown }: SpillMarks): void {
		this.writtenOver.set(sheet, new Set(written))

		if (shown.length === 0) this.shownSpills.delete(sheet)
		else this.shownSpills.set(sheet, new Set(shown))

		this.setLeft(sheet, left)
	}

	// Of cells put back among others, whose marks stay as they are.
	addSpillMarks(sheet: SheetId, { written, left, shown }: SpillMarks): void {
		for (const [marks, keys] of [
			[this.writtenOver, written],
			[this.shownSpills, shown]
		] as const) {
			if (keys.length === 0) continue

			const known = marks.get(sheet) ?? new Set()

			for (const key of keys) known.add(key)

			marks.set(sheet, known)
		}

		if (left.length > 0) this.setLeft(sheet, [...(this.leftBehind.get(sheet)?.ranges.values() ?? []), ...left])
	}

	// After a log's cells were put back: a value an array had spilled into one (CellState.spilled) is no value of the cell's
	// where Calculate Now has the array spill over it no more, or spill something else there. It is empty again then, for
	// the array to spill over, or holds what that spills there now. One an array gone from its cell left behind, or one the
	// array does not spill again before it calculates, waits for Calculate Now.
	private settleSpilled(log: CellLog, which: "before" | "after"): void {
		const anchors = new Map<SheetId, ReturnType<XlsxDocument["fillingCells"]>>()
		const anchorAt = (sheet: SheetId, row: number, col: number): ReturnType<ReturnType<XlsxDocument["fillingCells"]>> => {
			const anchorOf = anchors.get(sheet) ?? this.fillingCells(sheet)

			anchors.set(sheet, anchorOf)

			return anchorOf(row, col)
		}
		const settled = new Map<SheetId, { row: number; col: number; state: CellState }[]>()
		const engine = this.engine

		if (which === "before")
			log.before.forEach(({ own }, index) => {
				if (own === undefined) return

				const sheet = log.sheets[index] ?? 0
				const written = this.writtenOver.get(sheet) ?? new Set<number>()

				for (const key of own) written.add(key)

				this.writtenOver.set(sheet, written)
			})

		log.before.forEach((state, index) => {
			const sheet = log.sheets[index] ?? 0
			const row = log.rows[index] ?? 0
			const col = log.cols[index] ?? 0

			if (which === "after") {
				const after = log.after[index]

				if (
					this.holdsResults &&
					log.direct[index] === true &&
					!log.spilled.has(index) &&
					after !== undefined &&
					holdsContent(after) &&
					// (As statesBefore: anywhere else there is nothing it is told from.)
					(anchorAt(sheet, row, col) !== null || this.inLeft(sheet, row, col))
				)
					this.writtenOver.set(sheet, (this.writtenOver.get(sheet) ?? new Set()).add(cellKeyOf(row, col)))

				return
			}

			const spilled = state.spilled !== undefined

			if (!spilled && (!this.holdsResults || log.direct[index] !== true || state.kind === CellKind.EMPTY || state.formula >= 0))
				return

			const anchor = anchorAt(sheet, row, col)
			const model = this.model(sheet)
			const beside = (cell: { readonly row: number; readonly col: number }): ReturnType<FormulaEngine["spilledBeside"]> =>
				model === null || engine === null
					? null
					: engine.spilledBeside(this.engineIndex(sheet), cell, row, col, this.engineCell(model, row, col).content)
			// With the array's own cell put back too, what the array spilled then is put back with it.
			const together = anchor !== null && log.indexOf(sheet, anchor.row, anchor.col) >= 0

			if (!spilled) {
				// A value of the cell's own from before an array spilled there, one since gone or one there now, is none of that
				// array's.
				if (anchor === null ? this.inLeft(sheet, row, col) : !together && beside(anchor) !== null)
					this.writtenOver.set(sheet, (this.writtenOver.get(sheet) ?? new Set()).add(cellKeyOf(row, col)))

				return
			}

			this.writtenOver.get(sheet)?.delete(cellKeyOf(row, col))

			if (model === null || (anchor === null && this.leftAt(sheet, row, col))) return
			if (anchor !== null && (engine === null || together)) return

			const now = anchor === null ? undefined : beside(anchor)

			if (now === null) return

			// Nothing calculated since: the cell shows what it did, the engine given it empty, and what the array spills there
			// now waits for Calculate Now.
			if (state.spilled === this.calculations && anchor !== null) {
				if (this.manualCalc) {
					this.shownSpills.set(sheet, (this.shownSpills.get(sheet) ?? new Set()).add(cellKeyOf(row, col)))
					this.holdBack(sheet, cellKeyOf(row, col), { sheet: 0, row, col, ...(now ?? { value: null }), spilled: true })
				}

				return
			}

			if (now === undefined && anchor !== null && this.manualCalc) {
				this.shownSpills.set(sheet, (this.shownSpills.get(sheet) ?? new Set()).add(cellKeyOf(row, col)))
				this.holdBack(sheet, cellKeyOf(row, col), { sheet: 0, row, col, value: null, spilled: true })

				return
			}

			const cells = settled.get(sheet) ?? []

			settled.set(sheet, cells)
			cells.push({ row, col, state: now === undefined ? emptyState(state.style) : this.spilledState(model, now, state.style) })
		})

		for (const [sheet, cells] of settled) this.writeCells(sheet, cells)
	}

	// Writes a cell, keeping the shared strings' reference count and the change log in step. `restore`: the cell is
	// put back as it was (an undo or redo), so it stays though it holds nothing and is again the source cell it was.
	write(sheet: SheetId, row: number, col: number, state: CellState, restore = false): void {
		const model = this.model(sheet)

		if (model === null) return

		const store = model.store as SheetStore
		const write = this.cellWrite(sheet, store, row, col, state, restore)

		store.setCell(row, col, write.kind, write.value, write.style, write.formula, write.origin)
		this.wrote(sheet, write.delta, write.formulaChanged)

		if (this.storingResults) this.workbook.changes.sheetResults(sheet, { startRow: row, startCol: col, endRow: row, endCol: col })
	}

	// write for many cells of one sheet, each named once: the store rebuilds each block they fall in once
	// (SheetStore.setCells), where one write after another copies a block for every row or cell added.
	writeCells(
		sheet: SheetId,
		cells: readonly { readonly row: number; readonly col: number; readonly state: CellState }[],
		restore = false
	): void {
		const only = cells.length === 1 ? cells[0] : undefined

		if (only !== undefined) {
			this.write(sheet, only.row, only.col, only.state, restore)

			return
		}

		const model = this.model(sheet)

		if (model === null || cells.length === 0) return

		const store = model.store as SheetStore
		const writes: CellWrite[] = []
		let delta = 0
		let formulaChanged = false

		for (const { row, col, state } of cells) {
			const write = this.cellWrite(sheet, store, row, col, state, restore)

			writes.push(write)
			delta += write.delta
			formulaChanged ||= write.formulaChanged
		}

		store.setCells(writes)
		this.wrote(sheet, delta, formulaChanged)

		if (this.storingResults) {
			const area = { startRow: SHEET_MAX_ROWS, startCol: SHEET_MAX_COLS, endRow: -1, endCol: -1 }

			for (const { row, col } of cells) {
				area.startRow = Math.min(area.startRow, row)
				area.startCol = Math.min(area.startCol, col)
				area.endRow = Math.max(area.endRow, row)
				area.endCol = Math.max(area.endCol, col)
			}

			this.workbook.changes.sheetResults(sheet, area)
		}
	}

	// What write gives the store for one cell (its old content read before anything is written), with the shown
	// result kept or dropped.
	private cellWrite(
		sheet: SheetId,
		store: SheetStore,
		row: number,
		col: number,
		state: CellState,
		restore: boolean
	): CellWrite & { readonly delta: number; readonly formulaChanged: boolean } {
		const slot = store.locate(row, col)
		const oldKind = slot < 0 ? CellKind.EMPTY : store.kind(slot)
		const oldFormula = slot < 0 ? -1 : store.formula(slot)
		const kind = state.present ? state.kind : CellKind.EMPTY
		const formula = state.present ? state.formula : -1
		const delta = (oldKind === CellKind.SHARED_STRING ? -1 : 0) + (kind === CellKind.SHARED_STRING ? 1 : 0)

		if (oldFormula !== formula) {
			this.alone.get(sheet)?.delete(cellKeyOf(row, col))

			if (!this.storingResults && this.spillsAt(store, slot, row, col)) this.leaveArray(sheet, store.formulas.ref(oldFormula))
		}

		// (settleSpilled marks it again where a redo fills it.)
		if (kind === CellKind.EMPTY && formula < 0) this.writtenOver.get(sheet)?.delete(cellKeyOf(row, col))
		// (A format given alone leaves what it shows.)
		if (slot < 0 || oldFormula !== formula || oldKind !== kind || store.value(slot) !== state.value)
			this.shownSpills.get(sheet)?.delete(cellKeyOf(row, col))

		const results = this.shownResults.get(sheet)

		if (state.shown === undefined) {
			results?.delete(cellKeyOf(row, col))
		} else {
			let map = results

			if (map === undefined) {
				map = new Map()
				this.shownResults.set(sheet, map)
			}

			map.set(cellKeyOf(row, col), state.shown)
		}

		return {
			row,
			col,
			kind,
			value: state.present ? state.value : 0,
			style: state.present ? state.style : 0,
			formula,
			// Put back as it was (an undo or redo), or a paste carrying a source cell's markup (CARRIED).
			origin: state.present && state.origin !== undefined && (restore || state.origin >= CARRIED) ? state.origin : -1,
			delta,
			formulaChanged: oldFormula !== formula
		}
	}

	// The change log after cells were written: their rows (results being stored marked where they lie, by the caller),
	// the shared strings' references, the formulas.
	private wrote(sheet: SheetId, delta: number, formulaChanged: boolean): void {
		const strings = this.workbook.sharedStrings

		if (!this.storingResults) this.workbook.changes.sheetRows(sheet)

		if (delta !== 0) strings.adjustReferences(delta)
		if (delta !== 0 || strings.length > strings.sourceLength) this.workbook.changes.sharedStringsAppended()
		if (formulaChanged) this.workbook.changes.formulasChanged()
	}

	// writeCells in parts of WRITE_SLICE cells, yielding between them once the clock's slice is up (a large paste, fill
	// or undo in the in-thread host). Each cell is named once, so the parts may go in any order.
	async writeCellsSliced(
		sheet: SheetId,
		cells: readonly { readonly row: number; readonly col: number; readonly state: CellState }[],
		restore: boolean,
		clock: SliceClock | undefined
	): Promise<void> {
		if (clock === undefined || cells.length <= WRITE_SLICE) {
			this.writeCells(sheet, cells, restore)

			return
		}

		for (let start = 0; start < cells.length; start += WRITE_SLICE) {
			this.writeCells(sheet, cells.slice(start, start + WRITE_SLICE), restore)

			if (clock.due) await clock.pause()
		}
	}

	// The writer CellLog.restore takes.
	readonly restoreCell = (sheet: SheetId, row: number, col: number, state: CellState): void => {
		this.write(sheet, row, col, state, true)
	}

	// Writes back every cell of a log as it was before (undo) or after (redo) the edit, a sheet's cells at once
	// (writeCells): a log names each cell once, so the order CellLog.restore keeps does not matter here.
	// `formats`: the edit gave formats alone (formatRestored), as it did to the cells of CellLog.formatted.
	restoreLog(log: CellLog, which: "before" | "after", formats = false): void {
		for (const [sheet, cells] of this.logCells(log, which, formats)) this.writeCells(sheet, cells, true)
	}

	// restoreLog in slices (writeCellsSliced).
	async restoreLogSliced(log: CellLog, which: "before" | "after", clock: SliceClock | undefined): Promise<void> {
		for (const [sheet, cells] of this.logCells(log, which)) await this.writeCellsSliced(sheet, cells, true, clock)

		this.settleSpilled(log, which)
	}

	// What a logged cell given a format alone is to hold as `which` side of the edit has it: what it held, or what it has
	// come to hold since (Calculate Now stores results no log has), in the format it had.
	formatRestored(log: CellLog, which: "before" | "after", index: number): CellState | undefined {
		const [state, other] = which === "before" ? [log.before[index], log.after[index]] : [log.after[index], log.before[index]]

		if (state === undefined || other === undefined) return state

		const now = this.state(log.sheets[index] ?? 0, log.rows[index] ?? 0, log.cols[index] ?? 0)

		if (sameContent(now, other)) return state

		return now.kind === CellKind.EMPTY && now.formula < 0 ? emptyState(state.style) : { ...now, style: state.style, origin: -1 }
	}

	// A log's cells as they were before or after its edit, by sheet.
	private logCells(
		log: CellLog,
		which: "before" | "after",
		formats = false
	): Map<SheetId, { row: number; col: number; state: CellState }[]> {
		const states = which === "before" ? log.before : log.after
		const bySheet = new Map<SheetId, { row: number; col: number; state: CellState }[]>()

		for (let i = 0; i < log.size; i++) {
			const state = formats || log.formatted.has(i) ? this.formatRestored(log, which, i) : states[i]
			const sheet = log.sheets[i] ?? 0

			if (state === undefined) continue

			let cells = bySheet.get(sheet)

			if (cells === undefined) {
				cells = []
				bySheet.set(sheet, cells)
			}

			cells.push({ row: log.rows[i] ?? 0, col: log.cols[i] ?? 0, state })
		}

		return bySheet
	}

	// --- Formula engine ---

	get hasFormulas(): boolean {
		return this.workbook.sheets.some(entry => (entry.model?.store.formulas.length ?? 0) > 0)
	}

	engineIndex(sheet: SheetId): number {
		return this.engineSheets.indexOf(sheet)
	}

	// A number as the engine calculates with it: under precision as displayed (calcPr fullPrecision="0") as cell format
	// `xf` shows it, else as it is. A number entered is stored so too, as Excel stores it.
	displayedValue(xf: number, value: number): number {
		return this.workbook.calc.fullPrecision ? value : displayedNumber(this.styles.numFmt(xf), value)
	}

	// A formula's number as its cell's format shows it, for an engine under precision as displayed (null otherwise).
	private displayedNumbers(
		sheetAt: (index: number) => SheetId | undefined
	): ((sheet: number, row: number, col: number, value: number) => number) | null {
		if (this.workbook.calc.fullPrecision) return null

		return (index, row, col, value) => {
			const sheet = sheetAt(index)
			const store = sheet === undefined ? null : ((this.model(sheet)?.store as SheetStore | undefined) ?? null)
			const slot = store === null ? -1 : store.locate(row, col)

			return slot < 0 || store === null ? value : this.displayedValue(store.style(slot), value)
		}
	}

	// The stored result of a formula cell, as the engine takes it in place of a formula it cannot read.
	private storedResult(model: XlsxSheetModel, kind: CellKind, value: number, shown?: ShownResult): RawCellContent | undefined {
		switch (kind) {
			case CellKind.EMPTY:
				// A result the session shows without storing it: held as the cell's result once given to the engine again.
				// The engine failing on it (an unparseable formula) is no result: given again, it fails the same way.
				if (shown === undefined || shown.value === null || FormulaEngine.unsupported(shown.value)) return undefined
				if (typeof shown.value === "string") return shown.error ? shown.value : `'${shown.value}`

				return shown.value
			case CellKind.NUMBER:
				return value
			case CellKind.BOOLEAN:
				return value !== 0
			case CellKind.ERROR: {
				// An error cell's text is read as stored: one that reads as a formula is held as text, never run.
				const text = model.store.strings.text(value)

				return text.startsWith("=") ? `'${text}` : text
			}
			case CellKind.SHARED_STRING:
			case CellKind.INLINE_STRING:
			case CellKind.FORMULA_STRING:
				return `'${this.stringOf(model, kind, value)}`
			case CellKind.DATE: {
				const serial = isoSerial(model.store.strings.text(value), this.dateBase)

				return Number.isNaN(serial) ? undefined : serial
			}
			default:
				return undefined
		}
	}

	// Formula cells the engine holds alone (FILEN.HELD.ALONE: their inputs are not known to it), by sheet and cell:
	// told stale here when what they read changes.
	private readonly alone = new Map<SheetId, Set<number>>()
	// What each of them reads, by sheet and cell (null: not known, so any edit), read when first needed.
	private readonly aloneInputs = new Map<SheetId, Map<number, readonly ReadArea[] | null>>()
	// The workbook's tables: name (upper case), sheet, range and header rows.
	private tables: readonly XlsxTableRange[] | null = null
	// The workbook's dynamic-array cell metadata (spill.ts), read with the tables or alone (loadDynamicArrays); null before.
	private dynamicArrays: DynamicArrays | null = null

	// The values the file keeps of the workbooks its formulas refer to, by what their brackets name ([1]); null until
	// read (loadTables), when such references keep their stored results.
	externalBooks: Map<string, ExternalBookValues> | null = null
	// The references into them the engine's formulas read (FILEN.EXTERNAL), each distinct one once.
	private readonly externalAreas = new ExternalAreas()

	async loadExternalBooks(): Promise<void> {
		if (this.externalBooks !== null) return

		const books = new Map<string, ExternalBookValues>()

		for (const link of await readExternalLinks(this.workbook)) if (link.values !== null) books.set(link.book, link.values)

		this.externalBooks ??= books
	}

	// Whether an array formula's cell metadata makes it a dynamic array.
	isDynamicArray(cellMetadata: number): boolean {
		return cellMetadata >= 0 && this.dynamicArrays?.dynamic.has(cellMetadata) === true
	}

	// Whether an array formula is a legacy one (Ctrl+Shift+Enter) over a block of cells: calculated as it fills its
	// block (legacyBlockFormula). One of a single cell takes the array's first value.
	legacyBlock(formula: XlsxFormula): boolean {
		const ref = formula.ref

		return ref !== null && (ref.endRow > ref.startRow || ref.endCol > ref.startCol) && !this.isDynamicArray(formula.cellMetadata)
	}

	// Whether a formula typed on a sheet, at `row`, `col`, is calculated as an array: one taking a table's column into an
	// operation (SUM(Table1[Amount]*2)) as it would a range, or one giving an array as the engine calculates it now (a
	// function lifted over a range: LEN(A1:A3)); the latter false without an engine to ask. `ranged`: whether a range, a
	// structured reference or a name of one stands in it (FormulaEngine.givesArray).
	givesArray(sheet: SheetId, formula: string, row: number, col: number, ranged: boolean): boolean {
		const engine = this.engine
		const index = this.engineIndex(sheet)
		const model = this.model(sheet)
		const brackets = holdsBracket(formula)
		const plain = model === null || (!brackets && (engine === null || index < 0)) ? null : this.enginePlain(model, formula, row, col)

		if (plain !== null && brackets && mayReturnArray(plain)) return true
		if (engine === null || index < 0) return false

		const text = plain === null ? null : engineArrayFormula(plain, this.nameAliases, this.lambdaNames)

		return (
			model !== null &&
			plain !== null &&
			text !== null &&
			engine.givesArray(index, text, ranged, () => this.engineOrdinary(model, plain), row, col)
		)
	}

	// The engine a query reads (formulaPreview, tracing), built from the cells as they stand when none is: false when
	// the workbook has none to build. A build that shows results of its own (hasMissingResults) is the session's
	// (`build`, SheetReadContext.engine), which reports them; one that shows none is made here, without a change sink.
	private async queryEngine(
		slicing: Slicing | undefined,
		signal: SheetAbortSignal | undefined,
		build: (() => Promise<void>) | undefined
	): Promise<boolean> {
		if (this.engine !== null) return true
		if (!this.allReady) await this.readyAllSheets(slicing, signal)
		if (this.closed || !this.allReady) return false

		await this.loadTables()

		if (this.closed) return false

		if (build !== undefined && this.hasFormulas && this.hasMissingResults) await build()
		else await this.buildEngineSliced(undefined, slicing === undefined ? this.hostClock() : sliceClock(slicing))

		return !this.closed && this.engine !== null
	}

	// Trace Precedents and Dependents: what `cell`'s formula reads directly, or the formulas that read it directly.
	async traceCell(
		request: SheetQueryRequest<"audit.trace">,
		slicing?: Slicing,
		signal?: SheetAbortSignal,
		build?: () => Promise<void>
	): Promise<SheetQueryResult<"audit.trace">> {
		if (!(await this.queryEngine(slicing, signal, build))) return { refused: "unavailable" }

		const engine = this.engine
		const index = this.engineIndex(request.sheet)

		if (engine === null || index < 0) return { refused: "unavailable" }

		const areas: SheetTraceArea[] = []

		if (request.direction === "precedents") {
			for (const area of engine.precedents(index, request.row, request.col)) {
				const sheet = this.engineSheets[area.sheet]

				if (sheet !== undefined) areas.push({ ...area, sheet })
			}
		} else {
			for (const cell of engine.directDependents(index, request.row, request.col)) {
				const sheet = this.engineSheets[cell.sheet]

				if (sheet !== undefined) areas.push({ sheet, startRow: cell.row, startCol: cell.col, endRow: cell.row, endCol: cell.col })
			}
		}

		return areas.length > SHEET_TRACE_LIMIT ? { areas: areas.slice(0, SHEET_TRACE_LIMIT), more: true } : { areas, more: false }
	}

	// A formula typed on a sheet (the file's syntax, without its "=") calculated as the engine would now, written to no
	// cell: the formulaPreview query. The engine is built from the cells as they stand when none is (queryEngine).
	async previewFormula(
		sheet: SheetId,
		formula: string,
		slicing?: Slicing,
		signal?: SheetAbortSignal,
		build?: () => Promise<void>
	): Promise<SheetQueryResult<"formulaPreview">> {
		if (!wellFormedFormula(formula)) return { refused: "formula" }

		if (!(await this.queryEngine(slicing, signal, build))) return { refused: "unavailable" }

		const engine = this.engine
		const index = this.engineIndex(sheet)
		const model = this.model(sheet)

		if (engine === null || index < 0 || model === null) return { refused: "unavailable" }

		if (holdsBracket(formula)) await this.loadTables()

		if (this.closed || this.engine !== engine) return { refused: "unavailable" }

		// Written to no cell: a structured reference to this row ([@Amount]) names nothing.
		const plain = this.enginePlain(model, formula, -1, -1)

		return plain === null ? { refused: "formula" } : previewFormula(engine, index, plain, this.nameAliases, this.lambdaNames)
	}

	// The cell metadata a new dynamic array is written with (the metadata part made for it first), or null when the
	// workbook cannot take one here: it is written as an ordinary formula then.
	newDynamicArrayCm(): number | null {
		if (this.dynamicArrays === null) return null

		const before = this.dynamicArrays
		const made = dynamicArrayCm(this.workbook, before)

		if (made === null) return null

		this.dynamicArrays = made.arrays

		if (made.made !== undefined) {
			const part = made.made
			const after = made.arrays

			this.madeMetadata = {
				remove: () => {
					part.remove()
					this.dynamicArrays = before
				},
				add: () => {
					part.add()
					this.dynamicArrays = after
				}
			}
		}

		return made.cm
	}

	// The metadata part newDynamicArrayCm made since last asked, for the edit that made it to take away on undo.
	takeMadeMetadata(): MadeMetadata | null {
		const made = this.madeMetadata

		this.madeMetadata = null

		return made
	}

	private madeMetadata: MadeMetadata | null = null

	private markAlone(sheet: SheetId, row: number, col: number): void {
		let cells = this.alone.get(sheet)

		if (cells === undefined) {
			cells = new Set()
			this.alone.set(sheet, cells)
		}

		const key = cellKeyOf(row, col)

		cells.add(key)
		this.aloneInputs.get(sheet)?.delete(key)
	}

	// A formula cell the engine calculates again after holding it alone.
	private releaseAlone(sheet: SheetId, row: number, col: number): void {
		const key = cellKeyOf(row, col)

		this.alone.get(sheet)?.delete(key)
		this.aloneInputs.get(sheet)?.delete(key)
	}

	// A formula cell the engine holds its result for, told stale here when what it reads changes.
	private held(model: XlsxSheetModel, row: number, col: number, value: RawCellContent, spill?: SpillSize): EngineCell {
		this.markAlone(model.id, row, col)

		return { row, col, content: new HeldResult(value), ...(spill !== undefined && { spill }) }
	}

	// Whether a block of a sheet holds a merged cell or a table, which a dynamic array does not spill over
	// (support.microsoft.com "How to correct a #SPILL! error": "Spill range has merged cells", "Spill range in
	// table"). Tables as last read (loadTables, before an edit recalculates).
	private spillBlocked(sheet: SheetId | undefined, range: SheetRange): boolean {
		const model = sheet === undefined ? null : this.model(sheet)

		if (sheet === undefined || model === null) return false

		const merges = model.merges

		for (let i = 0; i + 3 < merges.length; i += 4)
			if (
				(merges[i] ?? 0) <= range.endRow &&
				(merges[i + 2] ?? 0) >= range.startRow &&
				(merges[i + 1] ?? 0) <= range.endCol &&
				(merges[i + 3] ?? 0) >= range.startCol
			)
				return true

		return (this.tables ?? []).some(
			table =>
				table.sheet === sheet &&
				table.range.startRow <= range.endRow &&
				table.range.endRow >= range.startRow &&
				table.range.startCol <= range.endCol &&
				table.range.endCol >= range.startCol
		)
	}

	// A structure edit moved, renamed or removed what held results read (tables, names, cells): the tables are read
	// again (loadTables) and what each held result reads is worked out again when next needed. `shifted`: cells moved
	// without the rest of their rows or columns, which the engine is given again rather than moves.
	structureChanged(shifted = false): void {
		this.changedUnder ??= { engine: this.engine }
		this.tables = null
		this.cellsShifted ||= shifted
		this.structuredCache = null
		this.aloneInputs.clear()
	}

	// Reads the workbook's dynamic-array cell metadata once (its metadata part alone; no sheet or table part).
	async loadDynamicArrays(): Promise<void> {
		this.dynamicArrays ??= this.workbook.format === "ods" ? ODS_DYNAMIC_ARRAYS : await readDynamicArrays(this.workbook)
	}

	// Reads every table part once, as edits left it (what structured references in held formulas read). A table part
	// another edit rewrites is left out: a formula naming it reads what is not known.
	async loadTables(): Promise<void> {
		await this.loadDynamicArrays()
		await this.loadExternalBooks()

		if (this.tables !== null) return

		const tables: XlsxTableRange[] = []
		const state = refState(this.workbook)

		for (const entry of this.workbook.sheets) {
			const edits = this.workbook.changes.relationships.get(entry.part)
			const relationships = [
				...(entry.model?.relationships.all ?? []).filter(relationship => edits?.removed.has(relationship.id) !== true),
				...(entry.model === null ? [] : (edits?.added ?? []))
			]

			for (const relationship of relationships) {
				if (relationship.external || !relationship.type.endsWith("/table") || relationship.partName === undefined) continue

				let bytes: Uint8Array | null

				try {
					bytes = await state.partBytes(relationship.partName)
				} catch (error) {
					if (error instanceof RefRefused) continue

					throw error
				}

				if (bytes === null) continue

				const markup = tablePart(bytes)

				if (markup === null) continue

				const root = markup.documentElement()
				const name = tableName(markup, root)
				const ref = markup.attribute(root, "ref")
				const range = ref === undefined ? null : parseRange(ref)
				const headerRows = Number(markup.attribute(root, "headerRowCount") ?? "1")
				const totalsRows = Number(markup.attribute(root, "totalsRowCount") ?? "0")

				if (name !== undefined && range !== null)
					tables.push({
						name: name.toUpperCase(),
						sheet: entry.id,
						range,
						headerRows,
						totalsRows,
						columns: tableColumnNames(markup, root),
						part: relationship.partName
					})
			}
		}

		// Formulas the engine was given with structured references read the tables as they were: those naming a table
		// that changed shape are given again once the edit is done (settle).
		const before = this.resolvedTables

		if (before !== null) {
			const { reshaped, moved } = reshapedTables(before, tables, this.cellsShifted)

			if (this.readsTables) appendAll(this.reshaped, reshaped)

			this.tablesChanged ||= reshaped.length > 0 || moved

			// Cells resolved against the tables as they were read them as they are.
			if (reshaped.length === 0 && !moved) this.staleCells.clear()
		}

		this.cellsShifted = false
		this.tables = tables
		this.resolvedTables = tables
	}

	// The tables as structured references resolve against them (resolveStructured), by upper-case name: as last read,
	// those an edit is changing until they are read again (settle gives what read them then again). Null before they
	// are first read. Kept until the tables are read again or sheets are added, removed or renamed (structureChanged).
	private structuredTables(): ReadonlyMap<string, SheetTable> | null {
		const tables = this.tables ?? this.resolvedTables

		if (tables === null) return null

		const cached = this.structuredCache

		if (cached !== null && cached.tables === tables) return cached.map

		const map = new Map<string, SheetTable>()

		for (const table of tables) {
			const sheet = this.entry(table.sheet)

			if (sheet !== undefined)
				map.set(table.name, {
					name: table.name,
					sheet: sheet.name,
					ref: table.range,
					headerRows: table.headerRows,
					totalsRows: table.totalsRows,
					columns: table.columns
				})
		}

		this.structuredCache = { tables, map }

		return map
	}

	private structuredCache: { readonly tables: readonly XlsxTableRange[]; readonly map: ReadonlyMap<string, SheetTable> } | null = null
	// The tables last read, kept through structureChanged: what the engine's structured references were resolved against.
	private resolvedTables: readonly XlsxTableRange[] | null = null
	// Whether the engine was given a formula with a structured reference (resolved to its cells, or naming a table not
	// there yet).
	private readsTables = false
	// Tables that changed shape since the engine was given the formulas naming them, as before and as after.
	private reshaped: XlsxTableRange[] = []
	// The engine as the structure first changed since settle last ran (undefined: it did not).
	private changedUnder: { readonly engine: FormulaEngine | null } | undefined = undefined
	// Whether cells moved alone (structureChanged) since the tables were last read.
	private cellsShifted = false
	// Whether a table changed shape or place since settle last had INDIRECT read them again.
	private tablesChanged = false
	// Cells whose structured references were resolved against tables an edit was changing (by sheet, row *
	// SHEET_MAX_COLS + col): given again once the tables are read, unless they read as before.
	private staleCells = new Map<SheetId, Set<number>>()

	// A formula's text as the engine can read it: references to cells that are gone as #REF! (deadReferences), structured
	// references resolved (withoutBrackets) and positional names spelled out (positioned); null when it cannot be.
	private enginePlain(model: XlsxSheetModel, written: string, row: number, col: number): string | null {
		return this.positioned(model, this.withoutBrackets(model, deadReferences(written), row, col), row, col)
	}

	// An ordinary formula's text on a sheet (enginePlain) as the engine takes it.
	private engineOrdinary(model: XlsxSheetModel, plain: string): string | null {
		return engineOrdinaryFormula(plain, this.nameAliases, this.lambdaNames, (name, sheet) =>
			namedRanges(this.workbook).many(name, sheet ?? this.sheetName(model))
		)
	}

	// A formula's text with what holds a bracket as the engine can read it: its structured references (Table1[Amount],
	// [@Amount]) as the cells they name now, for the formula at `row`, `col` of `model` (no cell: row -1). Null when it
	// holds a bracket that cannot be resolved (a table or column not there, a this-row reference outside the table's rows,
	// another workbook).
	private withoutBrackets(model: XlsxSheetModel, written: string, row: number, col: number): string | null {
		if (!holdsBracket(written)) return written

		// References into other workbooks as the values the file keeps of them: none read yet keeps the stored result.
		const text = this.externalBooks === null ? written : externalValuesFormula(written, this.externalBooks, this.externalAreas)

		if (text === null) return null
		if (!holdsBracket(text)) return text

		const tables = this.structuredTables()
		const sheet = this.entry(model.id)
		const resolved = tables === null || sheet === undefined ? null : resolveStructured(text, tables, { sheet: sheet.name, row, col })

		if (this.tables === null && this.resolvedTables !== null && row >= 0) {
			let cells = this.staleCells.get(model.id)

			if (cells === undefined) {
				cells = new Set()
				this.staleCells.set(model.id, cells)
			}

			cells.add(row * SHEET_MAX_COLS + col)
		}

		// One naming a table not there yet reads it once a table of that name is made.
		this.readsTables = true

		if (resolved === null || holdsBracket(resolved)) return null

		return resolved
	}

	// What the text INDIRECT is given names of the workbook's tables, for the formula at `row`, `col` of `sheet` (no cell:
	// row -1): a table alone its data, a structured reference (Table1[Amount]) its cells, as a reference read on that
	// sheet. Undefined where it is no such reference; null before the tables are read, and for a this-row one outside the
	// table's rows.
	private indirectTable(sheet: SheetId | undefined, text: string, row: number, col: number): string | null | undefined {
		const entry = sheet === undefined ? undefined : this.entry(sheet)
		const bracket = text.indexOf("[")
		const name = (bracket < 0 ? text : text.slice(0, bracket)).toUpperCase()

		// An OpenDocument spreadsheet has no tables.
		if (entry === undefined || name === "" || this.workbook.format === "ods") return undefined

		const tables = this.structuredTables()

		if (tables === null) return null
		if (!tables.has(name)) return undefined

		const resolved = resolveStructured(bracket < 0 ? `${text}[]` : text, tables, { sheet: entry.name, row, col })

		if (resolved === null) return /@|#this row/iu.test(text) ? null : undefined

		return singleReference(resolved) === null ? undefined : resolved
	}

	// After an edit, its undo or redo: the tables an edit changed read again under a live engine, and what named them as
	// they were calculated again, INDIRECT after the formulas whose structured references did. What that stores is a step
	// of its own; `restored`, the steps undone or redone gave the cells their results back, and nothing is stored.
	async settle(changes: SheetChangeSink, restored: boolean): Promise<SheetEditStep | null> {
		const changedUnder = this.changedUnder

		this.changedUnder = undefined

		if (this.tables === null && this.engine !== null && this.resolvedTables !== null) await this.loadTables()

		const log = restored ? null : new CellLog()

		await this.settleStructured(log, changes)

		if (this.tablesChanged && !this.closed) {
			this.tablesChanged = false

			const engine = this.engine
			const results = engine === null ? [] : this.guarded(() => engine.tablesChanged())

			if (log === null) this.restoredResults(results)
			else this.apply(results, log, changes)
		}

		if (log === null) return null

		// An edit changed the structure without this engine: none calculated what reads the tables again, or one built
		// since shows results no log has.
		const unsettled = changedUnder !== undefined && (this.engine === null || this.engine !== changedUnder.engine)

		if (log.size === 0 && !unsettled) return null

		log.seal((sheet, row, col) => this.state(sheet, row, col))

		const restore = async (which: "before" | "after", sink: SheetChangeSink): Promise<void> => {
			await this.restoreLogSliced(log, which, this.hostClock())
			reportLogged(log, sink, "content")
		}

		return { bytes: log.bytes, unsettled, undo: sink => restore("before", sink), redo: sink => restore("after", sink) }
	}

	// The formulas whose structured references named tables an edit changed given to the engine again, in parts of
	// ENGINE_SLICE cells with evaluation held between them when the host slices. A table that only moved is left: the
	// engine moved what read it. What is calculated is stored, logged first; without a log it is not (settle).
	private async settleStructured(log: CellLog | null, changes: SheetChangeSink): Promise<void> {
		if (this.reshaped.length === 0 && this.staleCells.size === 0) return

		const reshaped = this.reshaped
		const stale = this.staleCells

		this.reshaped = []
		this.staleCells = new Map()

		const engine = this.engine

		// An engine built from here on resolves every structured reference anew.
		if (engine === null || this.closed || this.tables === null) return

		const clock = this.hostClock()
		const bySheet = await this.cellsReadingTables(reshaped, stale, clock)

		if (this.engine !== engine || this.closed) return

		// Only the cells whose references now resolve to other cells are given again: the engine already moved and
		// recalculated the rest (a row inserted or deleted inside a table).
		const given = new Map<SheetId, { row: number; col: number }[]>()
		let results: RecalculatedCell[]

		try {
			if (clock !== undefined) engine.holdEvaluation()

			for (const [sheet, list] of bySheet) {
				const model = this.model(sheet)
				const index = this.engineIndex(sheet)

				if (model === null || index < 0) continue

				const changed: { row: number; col: number }[] = []

				for (let start = 0; start < list.length; start += ENGINE_SLICE) {
					const cells: EngineCell[] = []

					for (let k = start; k < Math.min(start + ENGINE_SLICE, list.length); k++) {
						const at = list[k]

						if (at === undefined) continue

						const cell = this.engineCell(model, at.row, at.col)

						if (engine.holds(index, cell)) continue

						cells.push(cell)
						changed.push(at)
					}

					if (clock !== undefined) {
						if (cells.length > 0) engine.set(index, cells)

						if (clock.due) await clock.pause()
					}
				}

				if (changed.length > 0) given.set(sheet, changed)
			}

			results = clock === undefined ? [] : await engine.releaseEvaluation(true, clock)
		} catch {
			// Built again from the cells when next needed, as a failing recalculate leaves it.
			this.dropEngine()

			return
		}

		if (this.engine !== engine || this.closed) return

		if (clock === undefined) {
			for (const [sheet, list] of given) {
				if (log === null) this.restoredResults(this.recalculated(sheet, list))
				else this.recalculate(sheet, list, log, changes)
			}

			return
		}

		let first = true

		for (const [sheet, list] of given) {
			const now = first ? results : []

			if (log === null) this.restoredResults([...now, ...this.staleAlone(() => cellAreas(sheet, list), now)])
			else await this.applyRecalculatedSliced(sheet, list, now, log, changes, clock)

			first = false
		}
	}

	// The formula cells holding a bracket outside strings that name one of `tables` (Table1[...]) or stand in one's
	// range (a reference without a table name), with the cells of `also`, by sheet. A shared formula's text is judged
	// once, by its master. Yields to `clock` between blocks once its slice is up.
	private async cellsReadingTables(
		tables: readonly XlsxTableRange[],
		also: ReadonlyMap<SheetId, ReadonlySet<number>>,
		clock: SliceClock | undefined
	): Promise<Map<SheetId, { row: number; col: number }[]>> {
		const bySheet = new Map<SheetId, { row: number; col: number }[]>()
		const names = [...new Set(tables.map(table => `${table.name}[`))]
		// 0: no bracket; 1: a bracket, no table named; 2: a table named.
		const judge = (formulas: XlsxFormulaTable, id: number): number => {
			if (!(formulas instanceof FormulaTable ? formulas.holdsBracket(id) : holdsBracket(formulas.text(id)))) return 0

			const upper = formulas.text(id).toUpperCase()

			return names.some(name => upper.includes(name)) ? 2 : 1
		}

		for (const entry of this.workbook.sheets) {
			const store = entry.model?.store as SheetStore | undefined
			const extra = also.get(entry.id)

			if (store === undefined || this.engineIndex(entry.id) < 0) continue

			const list: { row: number; col: number }[] = []
			const areas = tables.filter(table => table.sheet === entry.id).map(table => table.range)

			if (names.length > 0) {
				const formulas = store.formulas
				const sharedJudged = new Map<number, number>()

				for (const block of store.blocks) {
					if (clock?.due === true) await clock.pause()

					if (block.formulas === null) continue

					for (let i = 0; i < block.rowCount; i++) {
						const row = block.firstRow + (block.rows[i] ?? 0)

						for (let k = block.rowStarts[i] ?? 0; k < (block.rowStarts[i + 1] ?? 0); k++) {
							const id = block.formulas[k] ?? -1

							if (id < 0) continue

							const kind = formulas.kind(id)
							let judged: number

							if (kind === FormulaKind.SHARED_CHILD || kind === FormulaKind.SHARED_MASTER) {
								const shared = formulas.sharedIndex(id)
								const known = sharedJudged.get(shared)

								if (known === undefined) {
									const master = formulas instanceof FormulaTable ? formulas.master(shared) : id

									judged = master >= 0 ? judge(formulas, master) : 0
									sharedJudged.set(shared, judged)
								} else judged = known
							} else judged = judge(formulas, id)

							if (judged === 0) continue

							const col = block.cols[k] ?? 0

							if (extra?.has(row * SHEET_MAX_COLS + col) === true) continue

							if (
								judged === 2 ||
								areas.some(area => row >= area.startRow && row <= area.endRow && col >= area.startCol && col <= area.endCol)
							)
								list.push({ row, col })
						}
					}
				}
			}

			if (extra !== undefined)
				for (const key of extra) list.push({ row: Math.floor(key / SHEET_MAX_COLS), col: key % SHEET_MAX_COLS })

			if (list.length > 0) bySheet.set(entry.id, list)
		}

		return bySheet
	}

	// A sheet's tables as edits left them.
	async sheetTables(sheet: SheetId): Promise<readonly XlsxTableRange[]> {
		await this.loadTables()

		return (this.tables ?? []).filter(table => table.sheet === sheet)
	}

	// The areas the formula `formula` at a cell reads (readAreas), a data table's formulas, input cells and values.
	private formulaReads(model: XlsxSheetModel, formula: number, row: number, col: number): ReadArea[] | null {
		const formulas = model.store.formulas

		if (formulas.kind(formula) === FormulaKind.DATA_TABLE) return dataTableLayout(formulas.formula(formula))?.reads(model.id) ?? []

		return this.readAreas(model, this.formulaText(model, formula, row, col), row, col, new Set())
	}

	// The areas a formula reads, through the defined names and tables it names; null when that is not known (OFFSET,
	// INDIRECT, a table not found).
	private readAreas(model: XlsxSheetModel, text: string, row: number, col: number, seen: Set<string>): ReadArea[] | null {
		const inputs = formulaInputs(text)

		if (inputs.dynamic) return null

		const areas: ReadArea[] = []
		const sheets = this.workbook.sheets

		for (const ref of inputs.refs) {
			const first =
				ref.sheet === null
					? sheets.findIndex(entry => entry.id === model.id)
					: sheets.findIndex(entry => sameSheet(entry.name, ref.sheet ?? ""))
			const last = ref.lastSheet === null ? first : sheets.findIndex(entry => sameSheet(entry.name, ref.lastSheet ?? ""))

			if (first < 0 || last < 0) continue

			const area = ref.area
			const box = {
				startRow: area.kind === "cols" ? 0 : Math.min(area.startRow, area.endRow),
				endRow: area.kind === "cols" ? SHEET_MAX_ROWS - 1 : Math.max(area.startRow, area.endRow),
				startCol: area.kind === "rows" ? 0 : Math.min(area.startCol, area.endCol),
				endCol: area.kind === "rows" ? SHEET_MAX_COLS - 1 : Math.max(area.startCol, area.endCol)
			}

			for (let index = Math.min(first, last); index <= Math.max(first, last); index++) {
				const sheet = sheets[index]

				if (sheet !== undefined) areas.push({ sheet: sheet.id, ...box })
			}
		}

		for (const table of inputs.tables) {
			const found =
				table === ""
					? this.tables?.find(
							candidate =>
								candidate.sheet === model.id &&
								row >= candidate.range.startRow &&
								row <= candidate.range.endRow &&
								col >= candidate.range.startCol &&
								col <= candidate.range.endCol
						)
					: this.tables?.find(candidate => candidate.name === table)

			if (found === undefined) return null

			areas.push({ sheet: found.sheet, ...found.range })
		}

		for (const name of new Set(inputs.names)) {
			const defined = this.workbook.definedNames.filter(entry => entry.name.toUpperCase() === name)

			if (defined.length === 0 || seen.has(name)) continue

			seen.add(name)

			for (const entry of defined) {
				const scope = entry.sheet === null ? model : (this.model(entry.sheet) ?? model)
				const more = this.readAreas(scope, entry.formula, row, col, seen)

				if (more === null) return null

				appendAll(areas, more)
			}
		}

		return areas
	}

	// Whether a formula cell already holds this result (or shows it, when it stores none).
	private holdsResult(sheet: SheetId, result: RecalculatedCell): boolean {
		const model = this.model(sheet)

		if (model === null) return false

		const store = model.store as SheetStore
		const slot = store.locate(result.row, result.col)

		return slot >= 0 && store.formula(slot) >= 0 && this.holdsValue(sheet, model, slot, result)
	}

	// Whether a cell's value is a result's.
	private holdsValue(sheet: SheetId, model: XlsxSheetModel, slot: number, result: RecalculatedCell): boolean {
		const store = model.store as SheetStore
		const value = store.value(slot)

		switch (store.kind(slot)) {
			case CellKind.NUMBER:
				// A result is rounded to 15 digits (FormulaEngine.held); the file's keeps them all.
				return result.error !== true && (result.value === value || result.value === FormulaEngine.held(value))
			case CellKind.BOOLEAN:
				return result.error !== true && result.value === (value !== 0)
			case CellKind.ERROR:
				return result.error === true && result.value === model.store.strings.text(value)
			case CellKind.FORMULA_STRING:
			case CellKind.SHARED_STRING:
			case CellKind.INLINE_STRING:
				return (
					result.error !== true &&
					typeof result.value === "string" &&
					result.value === this.stringOf(model, store.kind(slot), value)
				)
			case CellKind.EMPTY: {
				const shown = this.shownResults.get(sheet)?.get(cellKeyOf(result.row, result.col))

				return (
					shown !== undefined && shown.edited !== true && shown.value === result.value && shown.error === (result.error === true)
				)
			}
			default:
				return false
		}
	}

	// Whether a formula cell shows this result: the one calculated on open shown over the stored one, else the stored one.
	// Not one kept as a result this session could not calculate, which it now does.
	private showsResult(sheet: SheetId, model: XlsxSheetModel, slot: number, result: RecalculatedCell): boolean {
		const shown = this.shownResults.get(sheet)?.get(cellKeyOf(result.row, result.col))

		if (shown?.edited === true) return false

		return shown === undefined || (model.store as SheetStore).kind(slot) === CellKind.EMPTY
			? this.holdsValue(sheet, model, slot, result)
			: shown.value === result.value && shown.error === (result.error === true)
	}

	// The alone-held results the edit made stale: those reading what it wrote (`written`, the areas of its sheet the
	// engine was given, worked out only when something is held alone) or what the engine recalculated.
	private staleAlone(written: () => ReadArea[], results: readonly RecalculatedCell[]): RecalculatedCell[] {
		if (this.alone.size === 0 || this.engine === null) return []

		const changed = written()

		// What the engine reports that the cell already holds is no change (a volatile call gives a new error each time).
		for (const result of results) {
			const at = this.engineSheets[result.sheet]

			if (at !== undefined && result.stale !== true && !this.holdsResult(at, result))
				changed.push({ sheet: at, startRow: result.row, endRow: result.row, startCol: result.col, endCol: result.col })
		}

		// Each sheet's changes as one box first: most held results read none of it.
		const boxes = new Map<SheetId, ReadArea>()

		for (const area of changed) {
			const box = boxes.get(area.sheet)

			boxes.set(
				area.sheet,
				box === undefined
					? { ...area }
					: {
							sheet: area.sheet,
							startRow: Math.min(box.startRow, area.startRow),
							endRow: Math.max(box.endRow, area.endRow),
							startCol: Math.min(box.startCol, area.startCol),
							endCol: Math.max(box.endCol, area.endCol)
						}
			)
		}

		const stale: RecalculatedCell[] = []
		// Whether an area reads a change, once per distinct area: a table's calculated column reads one range.
		const verdicts = new Map<string, boolean>()

		for (const [held, keys] of this.alone) {
			const model = this.model(held)
			const index = this.engineIndex(held)

			if (model === null || index < 0) continue

			let inputs = this.aloneInputs.get(held)

			if (inputs === undefined) {
				inputs = new Map()
				this.aloneInputs.set(held, inputs)
			}

			for (const key of keys) {
				const row = Math.floor(key / SHEET_MAX_COLS)
				const col = key % SHEET_MAX_COLS
				let areas = inputs.get(key)

				if (areas === undefined) {
					const store = model.store as SheetStore
					const formula = store.formula(store.locate(row, col))

					areas = formula < 0 ? [] : this.formulaReads(model, formula, row, col)
					inputs.set(key, areas)
				}

				const reads =
					areas === null ||
					areas.some(area => {
						const box = boxes.get(area.sheet)

						if (box === undefined || !overlaps(area, box)) return false

						const id = `${area.sheet}:${area.startRow}:${area.endRow}:${area.startCol}:${area.endCol}`
						let hit = verdicts.get(id)

						if (hit === undefined) {
							hit = changed.some(cell => cell.sheet === area.sheet && overlaps(area, cell))
							verdicts.set(id, hit)
						}

						return hit
					})

				if (reads) stale.push({ sheet: index, row, col, ...this.engine.result(index, row, col), stale: true })
			}
		}

		return stale
	}

	// A cell as the engine takes it: text stays text whatever it looks like, dates are serials, and a formula
	// carries its stored result to fall back on. A formula the engine does not calculate as Excel does (an array
	// formula or data table, one calling a function the engine lacks, syntax it cannot read) holds that result
	// there instead, reported stale once what it reads changes; with none stored, it shows #NAME?.
	engineCell(model: XlsxSheetModel, row: number, col: number): EngineCell {
		const cell = this.givenCell(model, row, col)

		// Held alone before, its formula since one the engine calculates (its sheet put back, its name defined).
		if (this.alone.size > 0 && !(cell.content instanceof HeldResult)) this.releaseAlone(model.id, row, col)

		return cell
	}

	private givenCell(model: XlsxSheetModel, row: number, col: number): EngineCell {
		const store = model.store as SheetStore
		const slot = store.locate(row, col)

		if (slot < 0) return { row, col, content: null }

		const kind = store.kind(slot)
		const value = store.value(slot)
		const formula = store.formula(slot)

		if (formula < 0) {
			// Shown until Calculate Now alone.
			const content = this.showsLeft(model.id, row, col) ? null : (this.storedResult(model, kind, value) ?? null)

			return { row, col, content: typeof content === "number" ? this.displayedValue(store.style(slot), content) : content }
		}

		const stored = this.storedResult(model, kind, value, this.shownResults.get(model.id)?.get(cellKeyOf(row, col)))
		const formulaKind = store.formulas.kind(formula)

		// A dynamic array spills over what it calculates, a legacy array formula over a block fills its block (each
		// keeps its stored result where the engine cannot calculate it).
		if (formulaKind === FormulaKind.ARRAY) {
			const array = store.formulas.formula(formula)
			const ref = array.ref
			const dynamic = ref !== null && this.isDynamicArray(array.cellMetadata)

			if (ref !== null && ref.startRow === row && ref.startCol === col && (dynamic || this.legacyBlock(array))) {
				const spill = { rows: ref.endRow - ref.startRow + 1, cols: ref.endCol - ref.startCol + 1 }
				const text = this.formulaText(model, formula, row, col)
				const plain = this.enginePlain(model, text, row, col)
				// A block larger than the engine makes an array of keeps the file's results.
				const content =
					plain === null || (!dynamic && spill.rows * spill.cols > MAX_ARRAY_CELLS)
						? null
						: engineSpillFormula(dynamic ? plain : legacyBlockFormula(plain, spill), this.nameAliases, this.lambdaNames)

				if (
					content === null ||
					engineLacks(
						text,
						this.unknownNames.size === 0 ? undefined : this.unknownName,
						this.lambdaNames,
						this.workbook.format === "ods"
					)
				)
					return this.held(model, row, col, stored ?? NAME_ERROR, spill)

				const own = dynamic ? this.ownWithin(model.id, ref) : []

				return {
					row,
					col,
					content,
					spill,
					...(stored !== undefined && { fallback: stored }),
					...(own.length > 0 && { own: own.map(key => ({ row: Math.floor(key / SHEET_MAX_COLS), col: key % SHEET_MAX_COLS })) }),
					...(!dynamic && { fixed: true as const }),
					...(array.cellMetadata === ODS_UNSETTLED_CM && { unsettled: true as const })
				}
			}
		}

		// A data table calculates whole from the top-left cell of its results, filling them as a legacy array formula
		// fills its block; it keeps the file's results where it cannot be calculated (an input cell deleted, more cells
		// than the engine makes an array of).
		if (formulaKind === FormulaKind.DATA_TABLE) {
			const table = store.formulas.formula(formula)
			const ref = table.ref

			if (ref !== null && ref.startRow === row && ref.startCol === col) {
				const spill = { rows: ref.endRow - ref.startRow + 1, cols: ref.endCol - ref.startCol + 1 }
				const content = spill.rows * spill.cols > MAX_ARRAY_CELLS ? null : (dataTableLayout(table)?.formula ?? null)

				if (content === null) return this.held(model, row, col, stored ?? REF_ERROR, spill)

				return { row, col, content, spill, fixed: true, ...(stored !== undefined && { fallback: stored }) }
			}

			if (stored !== undefined) return this.held(model, row, col, stored)
		}

		const text = this.formulaText(model, formula, row, col)
		// A legacy array formula is evaluated as an array, its cell taking the first value (Excel's for one cell).
		const array = formulaKind === FormulaKind.ARRAY
		// Structured references are given as the cells they name; one that names nothing, or a reference into another
		// workbook, is known not to parse there: not given to it, which spares a failed parse.
		const plain = this.enginePlain(model, text, row, col)
		const engineText =
			plain === null
				? null
				: array
					? engineArrayFormula(plain, this.nameAliases, this.lambdaNames)
					: this.engineOrdinary(model, plain)
		const content = array && engineText !== null ? `=INDEX(${engineText.slice(1)},1,1)` : engineText

		const lacks = engineLacks(
			text,
			this.unknownNames.size === 0 ? undefined : this.unknownName,
			this.lambdaNames,
			this.workbook.format === "ods"
		)

		if (content === null) {
			const shown = stored ?? (lacks ? NAME_ERROR : undefined)

			return shown === undefined ? { row, col, content: UNPARSEABLE } : this.held(model, row, col, shown)
		}

		if (lacks) return this.held(model, row, col, stored ?? NAME_ERROR)

		return stored === undefined ? { row, col, content } : { row, col, content, fallback: stored }
	}

	// Defined names the engine lacks, upper case: what reads them is not calculated here.
	private unknownNames = new Set<string>()
	private readonly unknownName = (name: string): boolean => this.unknownNames.has(name)
	// Defined names holding a LAMBDA, upper case: a formula calls one as a function.
	private lambdaNames: ReadonlySet<string> = new Set()
	// Defined names the engine reads under an alias or as the reference they stand for, upper case.
	private nameAliases: ReadonlyMap<string, string> = new Map()
	// The aliases alone, as the engine was built with them: its names do not change while it lives.
	private builtAliases: ReadonlyMap<string, string> = new Map()
	// The names the engine was built with spelled as their one cell, upper case: only these are spelled anew.
	private builtCells: ReadonlySet<string> = new Set()
	// Defined names spelled in place in each formula using them (positionalNames), by positionalKey.
	private positional: ReadonlyMap<string, XlsxDefinedName> = new Map()
	// The defined names the engine is not given, upper case: unknownNames and the positional names. INDIRECT naming
	// one keeps the file's result. Changed in place, the engine holding it.
	private readonly withheldNames = new Set<string>()

	private setPositional(positional: ReadonlyMap<string, XlsxDefinedName>): void {
		this.positional = positional
		this.withheldNames.clear()

		for (const name of this.unknownNames) this.withheldNames.add(name)
		for (const entry of positional.values()) this.withheldNames.add(entry.name.toUpperCase())
	}

	// The defined names among `named` spelled in place in each formula reading them, by positionalKey: those holding a
	// relative reference or reading a range's one cell beside the formula (_xlfn.SINGLE), read against the formula's own
	// cell, or a 3-D one, whose sheets the engine is given one by one (it takes none of them in a name), those reading one
	// of them, and any other of their names (one name's definitions are all spelled in place, or all given to the engine).
	// A name holding a LAMBDA is called, never spelled.
	private static positionalNames(named: readonly XlsxDefinedName[], lambdas: ReadonlySet<string>): Map<string, XlsxDefinedName> {
		const positional = new Map<string, XlsxDefinedName>()
		const reading = new Set<string>()

		for (const entry of named) {
			const upper = entry.name.toUpperCase()

			if (
				!lambdas.has(upper) &&
				(holdsRelativeReference(entry.formula) || holdsSheetSpan(entry.formula) || SINGLE_CALL.test(entry.formula))
			)
				reading.add(upper)
		}

		if (reading.size === 0) return positional

		const reads = named.map(entry => formulaInputs(entry.formula).names)

		for (let added = true; added;) {
			added = false

			named.forEach((entry, index) => {
				const upper = entry.name.toUpperCase()

				if (!reading.has(upper) && !lambdas.has(upper) && reads[index]?.some(name => reading.has(name)) === true) {
					reading.add(upper)
					added = true
				}
			})
		}

		for (const entry of named) {
			const upper = entry.name.toUpperCase()

			if (reading.has(upper)) positional.set(positionalKey(entry.sheet, upper), entry)
		}

		return positional
	}

	// A formula at `row`, `col` of `model` with the positional names it reads spelled as what they read there
	// (positionedNames); null when they read one another without end, or when it is written to no cell (`row` -1) and
	// one reads against its cell.
	private positioned(model: XlsxSheetModel, text: string | null, row: number, col: number): string | null {
		if (text === null || this.positional.size === 0) return text

		const own = this.entry(model.id)

		if (own === undefined) return text

		let relative = false
		const read = positionedNames(text, own.name, Math.max(row, 0), Math.max(col, 0), (upper, sheet) => {
			const id = sameSheet(sheet, own.name) ? own.id : this.workbook.sheets.find(entry => sameSheet(entry.name, sheet))?.id
			const found =
				(id === undefined ? undefined : this.positional.get(positionalKey(id, upper))) ??
				this.positional.get(positionalKey(null, upper))

			if (found === undefined) return undefined

			relative ||= row < 0 && holdsRelativeReference(found.formula)

			return { formula: deadReferences(found.formula), scope: found.sheet === null ? null : (this.entry(found.sheet)?.name ?? null) }
		})

		return relative ? null : read
	}

	// `aliases` with every name defined once among `named` as one absolute cell spelled as that cell: the engine would
	// read the name as a value (an empty cell as 0, which ISBLANK takes for a number). Ranges stay names (one range for
	// every use).
	private static spelledNames(named: readonly XlsxDefinedName[], aliases: ReadonlyMap<string, string>): Map<string, string> {
		const definitions = new Map<string, number>()

		for (const entry of named) definitions.set(entry.name.toUpperCase(), (definitions.get(entry.name.toUpperCase()) ?? 0) + 1)

		const spelled = new Map(aliases)

		for (const entry of named) {
			const upper = entry.name.toUpperCase()
			const reference = definitions.get(upper) === 1 ? absoluteCell(entry.formula) : null

			if (reference !== null) spelled.set(upper, reference)
		}

		return spelled
	}

	// After an edit that moved the workbook's defined names under a live engine (rows or columns inserted or deleted,
	// and undone): a name of one cell is spelled where it now is in every formula the engine is given from here on. The
	// engine moves its own names with the edit. A name the engine holds as a name (a range, which a deletion may leave
	// one cell) stays that name.
	nameCellsMoved(): void {
		if (this.engine === null) return

		const held = new Set(this.engineSheets)
		const named = this.workbook.definedNames.filter(entry => entry.sheet === null || held.has(entry.sheet))
		const spelled = XlsxDocument.spelledNames(named, this.builtAliases)

		this.setPositional(XlsxDocument.positionalNames(named, this.lambdaNames))

		for (const name of [...spelled.keys()]) {
			if (this.builtCells.has(name)) continue

			const alias = this.builtAliases.get(name)

			if (alias === undefined) spelled.delete(name)
			else spelled.set(name, alias)
		}

		this.nameAliases = spelled
	}

	// After rows or columns of `edited` were inserted or deleted under a live engine (and undone): each formula reading a
	// positional name is given again, the name spelled where the formula now is, where the engine may have moved it
	// otherwise. It moved what it was given as fixed references, where a relative name reads from the formula's cell, a
	// 3-D reference stays as the cells of one of its sheets move, and an undone deletion brings back what it cut. Any
	// other name reads the same as before: giving it again costs a removal per formula, each as long as the list of
	// all that read those cells. What that recalculates is stored (logged).
	positionalCellsMoved(edited: SheetId, log: CellLog | null, changes: SheetChangeSink): void {
		const own = this.entry(edited)

		if (this.engine === null || this.positional.size === 0 || own === undefined) return

		const sheets = this.workbook.sheets.map(entry => entry.name)
		const positional = [...this.positional.values()]
		const reading = this.namesReading(
			new Set(
				positional
					.filter(({ formula }) => holdsRelativeReference(formula) || readsSheet(formula, own.name, sheets))
					.map(entry => entry.name.toUpperCase())
			)
		)
		const names = new Set(positional.map(entry => entry.name.toUpperCase()).filter(name => reading.has(name)))

		for (const [sheet, cells] of this.cellsNaming(names)) this.recalculate(sheet, cells, log, changes)
	}

	// The defined names as the engine takes them: under an alias when it cannot take the name, left out when it
	// cannot take what the name refers to (syntax it has no reading for, a function it lacks, a name it lacks in
	// turn), those recorded in unknownNames.
	private engineNames(entries: readonly XlsxSheetEntry[]): EngineName[] {
		const next = this.namesFor(entries)

		this.lambdaNames = next.lambdas
		this.unknownNames = next.unknown
		this.nameAliases = next.spelled
		this.builtAliases = next.aliases
		this.builtCells = next.cells
		this.setPositional(next.positional)

		return next.names.map(entry => entry.name)
	}

	// engineNames' reading of the workbook's names for the engine's sheets `entries` (in its order), changing nothing:
	// the names it is given (with the workbook's own name, upper case), those it lacks, those holding a LAMBDA, the
	// aliases, the spellings and the names spelled as their one cell.
	private namesFor(entries: readonly XlsxSheetEntry[]): {
		readonly names: readonly { readonly upper: string; readonly name: EngineName }[]
		readonly unknown: Set<string>
		readonly lambdas: ReadonlySet<string>
		readonly aliases: ReadonlyMap<string, string>
		readonly spelled: ReadonlyMap<string, string>
		readonly cells: ReadonlySet<string>
		readonly positional: ReadonlyMap<string, XlsxDefinedName>
	} {
		const named: { named: XlsxDefinedName; scope: number | undefined }[] = []

		for (const entry of this.workbook.definedNames) {
			const scope = entry.sheet === null ? undefined : entries.findIndex(sheet => sheet.id === entry.sheet)

			if (scope === undefined || scope >= 0) named.push({ named: entry, scope })
		}

		const taken = new Set(this.workbook.definedNames.map(entry => entry.name.toUpperCase()))
		const aliases = new Map<string, string>()

		for (const index of FormulaEngine.unnamable(named.map(entry => entry.named.name))) {
			const upper = named[index]?.named.name.toUpperCase() ?? ""

			if (aliases.has(upper)) continue

			let alias = `FILEN.NAME.${String(aliases.size + 1)}`

			while (taken.has(alias)) alias += "_"

			aliases.set(upper, alias)
		}

		const spelled = XlsxDocument.spelledNames(
			named.map(entry => entry.named),
			aliases
		)

		// The names holding a LAMBDA, which formulas call as functions (MyFn(2)).
		const lambdas = new Set(
			named.filter(({ named: entry }) => LAMBDA_NAME.test(entry.formula)).map(({ named: entry }) => entry.name.toUpperCase())
		)

		const positional = XlsxDocument.positionalNames(
			named.map(entry => entry.named),
			lambdas
		)
		const spelledInPlace = new Set([...positional.values()].map(entry => entry.name.toUpperCase()))

		const candidates = named.flatMap(({ named: entry, scope }) => {
			if (spelledInPlace.has(entry.name.toUpperCase())) return []

			const name = {
				name: aliases.get(entry.name.toUpperCase()) ?? entry.name,
				expression: engineFormula(deadReferences(entry.formula), spelled, lambdas)
			}

			return [{ named: entry, name: scope === undefined ? name : { ...name, scope } }]
		})
		const refused = FormulaEngine.refusedNames(
			entries.map(entry => entry.name),
			candidates.map(candidate => candidate.name),
			index => {
				const store = entries[index]?.model?.store as SheetStore | undefined

				return store === undefined ? undefined : { height: store.rowExtent, width: store.colExtent }
			}
		)
		const unknown = new Set<string>()

		candidates.forEach((candidate, index) => {
			// A LAMBDA's 3-D reference is not spelled in place (positionalNames).
			if (refused.has(index) || holdsSheetSpan(candidate.named.formula)) unknown.add(candidate.named.name.toUpperCase())
		})

		// A name reading one the engine lacks is lacking too: until none is added.
		for (let added = true; added;) {
			added = false

			for (const { named: entry } of named) {
				const upper = entry.name.toUpperCase()

				if (!unknown.has(upper) && engineLacks(entry.formula, name => unknown.has(name), lambdas, this.workbook.format === "ods")) {
					unknown.add(upper)
					added = true
				}
			}
		}

		return {
			names: candidates.flatMap(candidate => {
				const upper = candidate.named.name.toUpperCase()

				return unknown.has(upper) ? [] : [{ upper, name: candidate.name }]
			}),
			unknown,
			lambdas,
			aliases,
			spelled,
			cells: new Set([...spelled].filter(([name, spelling]) => spelling !== aliases.get(name)).map(([name]) => name)),
			positional
		}
	}

	// Results the file lacks, and those open calculates again (volatile formulas, what the OpenDocument reader marked)
	// with what reads them, shown while the workbook is only viewed, as Excel and LibreOffice calculate the cells that
	// need it alone: an engine is built from those formulas and every cell they read in turn (formulas among them
	// calculated as the whole workbook's engine would), shows its results as buildEngine does and is dropped. False
	// when what a formula reads is not known (OFFSET, INDIRECT, a table not found, a defined name holding a LAMBDA or a
	// relative reference), under fullCalcOnLoad (every formula), or when it reaches too much of the workbook to spare
	// anything: the whole engine is built then.
	private async calculateForView(changes: SheetChangeSink, clock: SliceClock | undefined): Promise<boolean> {
		if (this.engine !== null) return true

		const scanned = await this.runBuild(this.viewedCells(), clock)

		// Closed or an engine built while the scan was paused: nothing is left to show here.
		if (scanned === "stopped") return true
		if (scanned === null) return false

		const built =
			this.engine !== null
				? null
				: clock === undefined
					? this.buildEngine(changes, scanned)
					: await this.runBuild(this.buildingEngine(changes, scanned, true), clock)

		if (this.closed) return true

		// Only the engine built here goes with its results shown; one a build found in its place stays.
		if (built === null) return this.engine !== null || (await this.calculateForView(changes, clock))

		this.dropEngine()
		this.viewCalculated = true

		return true
	}

	// The cells calculateForView builds its engine from, by engine sheet index: null where the whole workbook's is built,
	// "stopped" where the session closed or an engine was built between two yields. Only tiles are read meanwhile (the
	// session's other calls wait), so the cells stay as they are.
	private *viewedCells(): Generator<void, ReadonlySet<number>[] | "stopped" | null> {
		if (this.workbook.calc.fullCalcOnLoad && this.hasFormulas) return null

		const stopped = (): boolean => this.closed || this.engine !== null
		let read = 0

		for (const named of this.workbook.definedNames) {
			if (LAMBDA_NAME.test(named.formula)) return null

			const inputs = formulaInputs(named.formula)

			if (inputs.dynamic || !inputs.refs.every(ref => absoluteArea(ref.area))) return null
		}

		const entries = this.worksheets().filter(entry => entry.model !== null)
		const stores = entries.map(entry => (entry.model as XlsxSheetModel).store as SheetStore)
		const indices = new Map(entries.map((entry, index) => [entry.id, index]))
		const included = entries.map(() => new Set<number>())
		let cells = 0

		for (const store of stores) for (const block of store.blocks) cells += block.cellCount

		const budget = cells * VIEW_WORK_PER_CELL
		let work = 0
		// Formula cells whose inputs are still to be included, as engine sheet index, row and column.
		const queue: number[] = []
		// Each sheet's multi-cell array formulas (anchor and block), read once asked: a cell of a block is its anchor's.
		const arrays: (number[] | undefined)[] = []
		const arraysOf = (index: number): number[] => {
			let known = arrays[index]

			if (known === undefined) {
				known = []

				const table = stores[index]?.formulas
				const anchors = new Set<number>()

				for (let id = 0; id < (table?.length ?? 0); id++) {
					const kind = table?.kind(id)

					if (table === undefined || (kind !== FormulaKind.ARRAY && kind !== FormulaKind.DATA_TABLE)) continue

					const ref = table.formula(id).ref

					if (ref === null || (ref.startRow === ref.endRow && ref.startCol === ref.endCol)) continue
					if (anchors.has(cellKeyOf(ref.startRow, ref.startCol))) continue

					anchors.add(cellKeyOf(ref.startRow, ref.startCol))
					known.push(ref.startRow, ref.startCol, ref.endRow, ref.endCol)
				}

				arrays[index] = known
			}

			return known
		}
		const include = (index: number, row: number, col: number, formula: number): void => {
			const keys = included[index]
			const key = cellKeyOf(row, col)

			if (keys === undefined || keys.has(key)) return

			keys.add(key)

			if (formula >= 0) queue.push(index, row, col)
		}
		const includeArea = function* (
			index: number,
			startRow: number,
			startCol: number,
			endRow: number,
			endCol: number
		): Generator<void, void> {
			const store = stores[index]

			if (store === undefined) return

			for (const block of store.blocks) {
				if (block.rowCount === 0 || block.lastRow < startRow || block.firstRow > endRow) continue

				for (let i = 0; i < block.rowCount; i++) {
					const row = block.firstRow + (block.rows[i] ?? 0)

					work++

					if (++read % VIEW_READ_PART === 0) {
						yield

						if (stopped()) return
					}

					if (row < startRow || row > endRow) continue

					for (let k = block.rowStarts[i] ?? 0, end = block.rowStarts[i + 1] ?? 0; k < end; k++) {
						const col = block.cols[k] ?? 0

						if (col > endCol) break

						work++

						if (col >= startCol) include(index, row, col, block.formulas?.[k] ?? -1)
					}
				}
			}

			// A block an array formula fills holds what its anchor calculates.
			const blocks = arraysOf(index)

			for (let i = 0; i + 3 < blocks.length; i += 4) {
				const row = blocks[i] ?? 0
				const col = blocks[i + 1] ?? 0

				if (row <= endRow && (blocks[i + 2] ?? 0) >= startRow && col <= endCol && (blocks[i + 3] ?? 0) >= startCol)
					include(index, row, col, store.formula(store.locate(row, col)))
			}
		}

		// What open calculates; the results calculated again are where what reads them starts from.
		let frontier = entries.map(() => new Set<number>())
		const xlsx = this.workbook.format !== "ods"
		let again = false

		for (const [index, entry] of entries.entries()) {
			const model = entry.model as XlsxSheetModel
			const store = model.store as SheetStore
			const shared = new Map<number, boolean>()

			for (const block of store.blocks) {
				const formulas = block.formulas

				if (formulas === null) continue

				for (let i = 0; i < block.rowCount; i++) {
					const row = block.firstRow + (block.rows[i] ?? 0)

					for (let k = block.rowStarts[i] ?? 0, end = block.rowStarts[i + 1] ?? 0; k < end; k++) {
						const formula = formulas[k] ?? -1

						if (formula < 0) continue

						if (++read % VIEW_READ_PART === 0) {
							yield

							if (stopped()) return "stopped"
						}

						const col = block.cols[k] ?? 0

						if (block.kinds[k] === CellKind.EMPTY) include(index, row, col, formula)
						else if (
							model.recalculate?.has(cellKeyOf(row, col)) === true ||
							(xlsx && this.volatileAt(store.formulas, formula, row, col, shared))
						) {
							include(index, row, col, formula)
							frontier[index]?.add(cellKeyOf(row, col))
							again = true
						}
					}
				}
			}
		}

		// What reads a result calculated again, through as many passes as the chain is long: every other formula with
		// the areas it reads (engine sheet index and box, five numbers each). Formulas the file keeps no result for are
		// among them: included already, they still pass a recalculated result on to what reads them.
		if (again) {
			const at: number[] = []
			const spans: number[] = []
			const areas: number[] = []

			for (const [index, entry] of entries.entries()) {
				const model = entry.model as XlsxSheetModel
				const keys = frontier[index]

				for (const block of stores[index]?.blocks ?? []) {
					const formulas = block.formulas

					if (formulas === null) continue

					for (let i = 0; i < block.rowCount; i++) {
						const row = block.firstRow + (block.rows[i] ?? 0)

						for (let k = block.rowStarts[i] ?? 0, end = block.rowStarts[i + 1] ?? 0; k < end; k++) {
							const formula = formulas[k] ?? -1
							const col = block.cols[k] ?? 0

							if (formula < 0 || keys?.has(cellKeyOf(row, col)) === true) continue

							if (++read % VIEW_READ_PART === 0) {
								yield

								if (stopped()) return "stopped"
							}

							const reads = this.formulaReads(model, formula, row, col)

							if (reads === null) return null

							at.push(index, row, col)
							spans.push(areas.length / 5)

							for (const area of reads) {
								const sheet = indices.get(area.sheet)

								if (sheet !== undefined) areas.push(sheet, area.startRow, area.startCol, area.endRow, area.endCol)
							}

							work += 1 + reads.length

							if (work > budget) return null
						}
					}
				}
			}

			spans.push(areas.length / 5)

			let pending = Array.from({ length: at.length / 3 }, (_, index) => index)

			for (let pass = 0; pending.length > 0; pass++) {
				if (pass === VIEW_PASSES || work > budget) return null

				const boxes = frontier.map(keys => boxOfKeys(keys))
				const next = entries.map(() => new Set<number>())
				const left: number[] = []
				let added = false

				work += pending.length

				for (const formula of pending) {
					let reads = false

					if (++read % VIEW_READ_PART === 0) {
						yield

						if (stopped()) return "stopped"
					}

					for (let a = spans[formula] ?? 0, end = spans[formula + 1] ?? 0; a < end && !reads; a++) {
						const sheet = areas[a * 5] ?? 0
						const box = boxes[sheet]
						const keys = frontier[sheet]
						const startRow = areas[a * 5 + 1] ?? 0
						const startCol = areas[a * 5 + 2] ?? 0
						const endRow = areas[a * 5 + 3] ?? 0
						const endCol = areas[a * 5 + 4] ?? 0

						if (
							box === null ||
							box === undefined ||
							keys === undefined ||
							startRow > box.endRow ||
							endRow < box.startRow ||
							startCol > box.endCol ||
							endCol < box.startCol
						)
							continue

						// Whichever is smaller: the area's cells looked up, or the recalculated cells tried against the area.
						if ((endRow - startRow + 1) * (endCol - startCol + 1) <= keys.size) {
							for (let row = startRow; row <= endRow && !reads; row++)
								for (let col = startCol; col <= endCol && !reads; col++) reads = keys.has(cellKeyOf(row, col))

							work += (endRow - startRow + 1) * (endCol - startCol + 1)
						} else {
							for (const key of keys) {
								const row = Math.floor(key / SHEET_MAX_COLS)
								const col = key % SHEET_MAX_COLS

								if (row >= startRow && row <= endRow && col >= startCol && col <= endCol) {
									reads = true
									break
								}
							}

							work += keys.size
						}

						// One pass tests every formula left against what was recalculated: the budget holds within it.
						if (work > budget) return null
					}

					if (!reads) {
						left.push(formula)
						continue
					}

					const index = at[formula * 3] ?? 0
					const row = at[formula * 3 + 1] ?? 0
					const col = at[formula * 3 + 2] ?? 0
					const store = stores[index]

					include(index, row, col, store === undefined ? -1 : store.formula(store.locate(row, col)))
					next[index]?.add(cellKeyOf(row, col))
					added = true
				}

				if (!added) break

				frontier = next
				pending = left
			}
		}

		// Every cell an included formula reads, formulas among them with what they read in turn.
		const seen = new Set<string>()

		while (queue.length > 0) {
			const col = queue.pop() ?? 0
			const row = queue.pop() ?? 0
			const index = queue.pop() ?? 0
			const model = entries[index]?.model
			const store = stores[index]

			if (model === null || model === undefined || store === undefined) continue

			const formula = store.formula(store.locate(row, col))

			if (formula < 0) continue

			// A cell of an array formula's block is calculated by its anchor.
			if (store.formulas.kind(formula) === FormulaKind.ARRAY) {
				const ref = store.formulas.formula(formula).ref

				if (ref !== null && (ref.startRow !== row || ref.startCol !== col))
					include(index, ref.startRow, ref.startCol, store.formula(store.locate(ref.startRow, ref.startCol)))
			}

			if (++read % VIEW_READ_PART === 0) yield

			const reads = this.formulaReads(model, formula, row, col)

			if (reads === null) return null

			for (const area of reads) {
				const sheet = indices.get(area.sheet)
				const key = `${String(sheet)}:${String(area.startRow)}:${String(area.startCol)}:${String(area.endRow)}:${String(area.endCol)}`

				if (sheet === undefined || seen.has(key)) continue

				seen.add(key)

				yield* includeArea(sheet, area.startRow, area.startCol, area.endRow, area.endCol)
			}

			if (stopped()) return "stopped"
			if (work > budget) return null
		}

		let kept = 0

		for (const keys of included) kept += keys.size

		// Most of the workbook: its own engine spares little, and editing reuses it.
		return kept * 2 > cells ? null : included
	}

	// Builds the engine from every worksheet as it stands (all of them must be ready). Formulas the file keeps no
	// result for are calculated and shown (not stored: the file is not changed by opening it). `only`: the cells it is
	// built from, by engine sheet index (calculateForView), every cell without.
	buildEngine(changes?: SheetChangeSink, only?: readonly ReadonlySet<number>[]): FormulaEngine {
		if (this.engine !== null) return this.engine

		const built = drain(this.buildingEngine(changes, only))

		if (built === null) throw new Error("spreadsheet: engine build left unused")

		return built
	}

	// buildEngine a part at a time between yields to `clock`, the engine's own build and calculation too. An engine
	// dropped meanwhile (the settings changed, the session closed or went view-only) leaves this build unused. A call
	// while one runs waits for it.
	async buildEngineSliced(changes: SheetChangeSink | undefined, clock: SliceClock | undefined): Promise<void> {
		while (this.slicedBuild !== null) await this.slicedBuild

		if (this.engine !== null || this.closed) return

		await this.loadPivots()

		while (this.slicedBuild !== null) await this.slicedBuild

		if (this.engine !== null || this.closed) return

		const run = this.runBuild(this.buildingEngine(changes, undefined, true), clock).then(() => undefined)

		this.slicedBuild = run

		try {
			await run
		} finally {
			if (this.slicedBuild === run) this.slicedBuild = null
		}
	}

	// The pivot tables GETPIVOTDATA reads, known before an engine for edits first calculates it, when a formula of the
	// workbook calls it (an OpenDocument file's are not read: its formulas keep their results).
	private async loadPivots(): Promise<void> {
		if (!this.pivotsRead && this.callsPivotData()) await this.loadPivotTables()
	}

	// Whether the tables were read (loadPivotTables).
	private pivotsRead = false

	// The pivot tables GETPIVOTDATA reads, read before a formula calling it is written (typed or pasted).
	async loadPivotTables(): Promise<void> {
		if (this.workbook.format === "ods" || !this.allReady || this.pivotsRead) return

		await loadPivotRecords(this)
		this.pivotsRead = true
	}

	// Whether a formula of the workbook calls GETPIVOTDATA (a shared formula's text judged by its master).
	private callsPivotData(): boolean {
		for (const entry of this.workbook.sheets) {
			const formulas = entry.model?.store.formulas

			if (formulas === undefined) continue

			for (let id = 0; id < formulas.length; id++) if (CALLS_PIVOT.test(formulas.text(id))) return true
		}

		return false
	}

	// The sliced build under way (buildEngineSliced), if any.
	private slicedBuild: Promise<void> | null = null
	// Whether a build is waiting for the host's turn between two of its slices.
	private buildPaused = false

	// Runs a build's steps, giving the host a turn once `clock`'s slice is up (runSliced), marked paused meanwhile.
	private async runBuild<T>(steps: Generator<void, T>, clock: SliceClock | undefined): Promise<T> {
		for (;;) {
			const step = steps.next()

			if (step.done === true) return step.value
			if (clock?.due !== true) continue

			this.buildPaused = true

			try {
				await clock.pause()
			} finally {
				this.buildPaused = false
			}
		}
	}

	// Whether the engine's build is paused between two of its slices: the cells are as they stood before it, so tiles
	// may be read meanwhile.
	get engineBuilding(): boolean {
		return this.buildPaused
	}

	// The host's slicing (useSlicing): what a build an edit needs yields to.
	private hostSlicing: Slicing | undefined = undefined

	useSlicing(slicing: Slicing | undefined): void {
		this.hostSlicing = slicing
	}

	// A clock over the host's slicing, if it has one.
	hostClock(): SliceClock | undefined {
		return this.hostSlicing === undefined ? undefined : sliceClock(this.hostSlicing)
	}

	// `sliced`: the build yields to the host, which may drop the engine or close the session meanwhile.
	private *buildingEngine(
		changes?: SheetChangeSink,
		only?: readonly ReadonlySet<number>[],
		sliced = false
	): Generator<void, FormulaEngine | null> {
		const drops = this.engineDrops
		let read = 0
		const entries = this.worksheets().filter(entry => entry.model !== null)
		// First: which names the formulas may read decides which formulas hold their results.
		const names = this.engineNames(entries)
		const missing: { sheet: number; row: number; col: number }[] = []
		// Formulas whose stored results are calculated again on open (Excel's full calculation under fullCalcOnLoad,
		// its recalculation of volatile formulas), and what reads them: shown over what the file stores.
		const fullCalc = this.workbook.calc.fullCalcOnLoad
		const xlsx = this.workbook.format !== "ods"
		const again: { sheet: number; row: number; col: number; volatile: boolean }[] = []
		// Arrays calculated here for the first time as what they are is not known (ODS_UNSETTLED_CM), by engine sheet.
		const unsettled: { row: number; col: number }[][] = []
		const sheets: EngineSheet[] = []

		for (let index = 0; index < entries.length; index++) {
			const entry = entries[index] as XlsxSheetEntry
			const model = entry.model as XlsxSheetModel
			const store = model.store as SheetStore
			const rows: EngineSheet["rows"] = []
			const formulas: EngineCell[] = []
			// Whether a shared formula is volatile, by shared index: its cells call what its master calls.
			const shared = new Map<number, boolean>()
			const keep = only === undefined ? undefined : (only[index] ?? NO_CELLS)

			let height = 0
			let width = 0

			// The formula cells, by row; the value cells are read apart (engineValues), straight from the blocks.
			for (const block of keep?.size === 0 ? [] : store.blocks) {
				for (let i = 0; i < block.rowCount; i++) {
					const row = block.firstRow + (block.rows[i] ?? 0)
					const start = block.rowStarts[i] ?? 0
					let end = block.rowStarts[i + 1] ?? 0

					if (keep !== undefined) while (end > start && !keep.has(cellKeyOf(row, block.cols[end - 1] ?? 0))) end--

					if (end <= start) continue

					height = row + 1
					width = Math.max(width, (block.cols[end - 1] ?? 0) + 1)

					let line: EngineSheet["rows"][number] | null = null

					for (let k = start; k < end; k++) {
						const col = block.cols[k] ?? 0
						const formula = block.formulas?.[k] ?? -1

						if (++read % ENGINE_READ_PART === 0) yield
						if (formula < 0 || (keep !== undefined && !keep.has(cellKeyOf(row, col)))) continue

						const cell = this.engineCell(model, row, col)

						line ??= []
						line[col] = cell.content

						if (cell.fallback !== undefined || cell.content instanceof HeldResult || cell.spill !== undefined)
							formulas.push(cell)
						if (cell.spill !== undefined && store.formulas.cellMetadata(formula) === ODS_UNSETTLED_CM)
							(unsettled[index] ??= []).push({ row, col })
						if (block.kinds[k] === CellKind.EMPTY) missing.push({ sheet: index, row, col })
						else if (!(cell.content instanceof HeldResult) && cell.spill === undefined) {
							const volatile =
								model.recalculate?.has(cellKeyOf(row, col)) === true ||
								(xlsx && this.volatileAt(store.formulas, formula, row, col, shared))

							if (fullCalc || volatile) again.push({ sheet: index, row, col, volatile })
						}
					}

					if (line === null) continue

					while (rows.length < row) rows.push([])

					rows[row] = line
				}
			}

			sheets.push({
				name: entry.name,
				rows,
				formulas,
				values: cell => this.engineValues(model, keep, cell),
				extent: { height, width }
			})
		}
		const sheetAt = (index: number): SheetId | undefined =>
			this.engineSheets.length > 0 ? this.engineSheets[index] : entries[index]?.id
		// Formulas write text (TEXT, &) in what the cells show and read text back in it: an OpenDocument session's
		// entries leave the locale's patterns out (entrySettings), its formulas keep them.
		const locale = this.ownSettings.locale
		const shown = this.shownLocale
		const engine = new FormulaEngine(
			sheets,
			names,
			this.dateBase,
			(index, row, col, holds = true) => {
				const sheet = sheetAt(index)

				if (sheet === undefined) return

				if (holds) this.markAlone(sheet, row, col)
				else this.releaseAlone(sheet, row, col)
			},
			(index, row) => this.rowState(sheetAt(index), row),
			locale === undefined || shown === undefined || locale.numFmt === shown ? locale : { ...locale, numFmt: shown },
			(index, range) => this.spillBlocked(sheetAt(index), range),
			(index, row, col) => this.formulaInput(sheetAt(index), row, col),
			this.workbook.format === "ods",
			this.workbook.calc.iterate
				? { count: this.workbook.calc.iterateCount, delta: this.workbook.calc.iterateDelta, recalculateOnLoad: fullCalc }
				: null,
			this.withheldNames,
			true,
			this.workbook.format === "ods"
				? undefined
				: (index, row, col) => {
						const sheet = sheetAt(index)

						return sheet === undefined ? undefined : pivotSnapshotAt(this, sheet, row, col)
					},
			this.externalAreas,
			this.displayedNumbers(sheetAt),
			{
				cell: (index, row, col) => {
					const sheet = sheetAt(index)

					return sheet === undefined ? null : this.cellFacts(sheet, row, col)
				},
				fileName: () => this.ownSettings.fileName ?? "",
				table: (text, index, row, col) => this.indirectTable(sheetAt(index), text, row, col)
			}
		)

		yield* engine.buildSteps()

		if ((sliced && this.closed) || this.engineDrops !== drops || this.engine !== null) {
			engine.destroy()

			return null
		}

		this.engine = engine
		this.engineSheets = entries.map(entry => entry.id)

		// An engine built to view is dropped with its results shown: it settles nothing.
		if (only === undefined) {
			this.settleArrays(engine, unsettled, changes)
			this.arraysSettled = true
		}

		// Dropped, the engine having failed on a block or many being settled as one: every array is settled for the next.
		if (this.engine !== engine) return yield* this.buildingEngine(changes, only, sliced)

		engine.setManual(this.manualCalc)

		for (const cell of missing) {
			const result = engine.result(cell.sheet, cell.row, cell.col)
			const sheet = this.engineSheets[cell.sheet] ?? 0

			this.setShown(
				sheet,
				cell.row,
				cell.col,
				result.value === CYCLE ? { value: 0, error: false } : { value: result.value, error: result.error === true }
			)
			changes?.content(sheet, { startRow: cell.row, startCol: cell.col, endRow: cell.row, endCol: cell.col })
		}

		if (again.length > 0) {
			for (const cell of again) this.showAgain(engine, cell.sheet, cell.row, cell.col, changes, false, cell.volatile)

			// What reads a volatile result gives another each open too (under fullCalcOnLoad it is in already, but shown
			// only where it differs).
			const volatile = fullCalc ? again.filter(cell => cell.volatile) : again

			if (volatile.length > 0)
				for (const cell of engine.dependents(volatile)) this.showAgain(engine, cell.sheet, cell.row, cell.col, changes, true, true)
		}

		return engine
	}

	// The OpenDocument matrices not marked dynamic or not (ODS_UNSETTLED_CM), by engine sheet, just calculated from the
	// cells as they stood: dynamic where the array fills the range exactly, else a legacy block, given to the engine as
	// one. No edit: the file says the same of either, and no cell shows another value until an edit recalculates it.
	private settleArrays(
		engine: FormulaEngine,
		unsettled: readonly (readonly { row: number; col: number }[])[],
		changes: SheetChangeSink | undefined
	): void {
		const legacy: EngineCell[][] = []
		let count = 0

		unsettled.forEach((cells, index) => {
			const sheet = this.engineSheets[index]
			const model = sheet === undefined ? null : this.model(sheet)

			if (sheet === undefined || model === null) return

			const store = model.store as SheetStore
			const blocks: EngineCell[] = []

			for (const { row, col } of cells) {
				const id = store.formula(store.locate(row, col))
				const formula = store.formulas.formula(id)
				const dynamic = engine.fillsRange(index, row, col)

				store.formulas.set(id, { ...formula, cellMetadata: dynamic ? ODS_DYNAMIC_CM : -1 })

				if (dynamic) continue

				blocks.push(this.engineCell(model, row, col))
				if (formula.ref !== null) changes?.content(sheet, formula.ref)
			}

			legacy[index] = blocks
			count += blocks.length
		})

		// Many in one set are one long task: the engine is built again, in slices, with them as they are.
		if (count >= REBUILD_BLOCKS) this.dropEngine()
		else
			legacy.forEach((blocks, index) => {
				if (blocks.length > 0 && this.engine === engine) this.guarded(() => engine.settleBlocks(index, blocks))
			})
	}

	// The value cells of a sheet (no formula) as the engine takes them (engineCell), row by row, read straight from the
	// store's blocks: a number is given as the block holds it. `keep`: the cells to give, every one without.
	private *engineValues(
		model: XlsxSheetModel,
		keep: ReadonlySet<number> | undefined,
		cell: (row: number, col: number, content: RawCellContent) => void
	): Generator<void, void> {
		const store = model.store as SheetStore
		const left = this.leftBehind.has(model.id)
		let read = 0

		// An engine built takes what an array's range holds for what it spilled, as in a file.
		this.shownSpills.delete(model.id)

		for (const block of keep?.size === 0 ? [] : store.blocks) {
			for (let i = 0; i < block.rowCount; i++) {
				const row = block.firstRow + (block.rows[i] ?? 0)
				const end = block.rowStarts[i + 1] ?? 0

				for (let k = block.rowStarts[i] ?? 0; k < end; k++) {
					if (++read % ENGINE_READ_PART === 0) yield
					if ((block.formulas?.[k] ?? -1) >= 0) continue

					const col = block.cols[k] ?? 0

					if (keep !== undefined && !keep.has(cellKeyOf(row, col))) continue

					if (left && this.showsLeft(model.id, row, col)) {
						this.holdBack(model.id, cellKeyOf(row, col), { sheet: 0, row, col, value: null, spilled: true })

						continue
					}

					const kind = (block.kinds[k] ?? CellKind.EMPTY) as CellKind
					const value = block.values[k] ?? 0
					const content =
						kind === CellKind.NUMBER ? this.displayedValue(block.styles[k] ?? 0, value) : this.storedResult(model, kind, value)

					if (content !== undefined && content !== null) cell(row, col, content)
				}
			}
		}
	}

	// Whether a formula calls a volatile function, a shared one's answer kept by shared index.
	private volatileAt(formulas: XlsxFormulaTable, id: number, row: number, col: number, shared: Map<number, boolean>): boolean {
		const kind = formulas.kind(id)

		if (kind !== FormulaKind.SHARED_MASTER && kind !== FormulaKind.SHARED_CHILD) return volatileFormula(formulas.text(id))

		const index = formulas.sharedIndex(id)
		let known = shared.get(index)

		if (known === undefined) {
			known = volatileFormula(kind === FormulaKind.SHARED_MASTER ? formulas.text(id) : formulas.expanded(id, row, col))
			shared.set(index, known)
		}

		return known
	}

	// A formula cell (engine sheet index) whose stored result is calculated again on open: the engine's result shown
	// in its place where it differs (not a circle or a result the engine cannot give, which keep the file's).
	// `reading`: a cell reading one, which may be no formula the engine calculates. `volatile`: a result that differs
	// at each calculation (a volatile call's, or what reads one), shown as recalculated even where it equals the file's:
	// another open calculates it again, so the file's is no result this session kept.
	private showAgain(
		engine: FormulaEngine,
		index: number,
		row: number,
		col: number,
		changes: SheetChangeSink | undefined,
		reading = false,
		volatile = false
	): void {
		const sheet = this.engineSheets[index]
		const model = sheet === undefined ? null : this.model(sheet)

		if (sheet === undefined || model === null) return

		if (reading) {
			const store = model.store as SheetStore
			const slot = store.locate(row, col)
			const formula = slot < 0 ? -1 : store.formula(slot)

			if (formula < 0 || store.kind(slot) === CellKind.EMPTY || this.alone.get(sheet)?.has(cellKeyOf(row, col)) === true) return

			// A dynamic array's values spill beside it, a data table's over the table (each calculated with the first edit).
			const kind = store.formulas.kind(formula)

			if (
				kind === FormulaKind.DATA_TABLE ||
				(kind === FormulaKind.ARRAY && this.isDynamicArray(store.formulas.formula(formula).cellMetadata))
			)
				return
		}

		const result = { sheet: index, row, col, ...engine.result(index, row, col) }
		const shows = result.value !== CYCLE && !FormulaEngine.unsupported(result.value) && (volatile || !this.holdsResult(sheet, result))
		const results = this.shownResults.get(sheet)
		const key = cellKeyOf(row, col)

		if (shows) this.setShown(sheet, row, col, { value: result.value, error: result.error === true, recalculated: true })
		else if (results?.get(key)?.recalculated === true) {
			this.traceShown(sheet, key)
			results.delete(key)
			this.workbook.changes.resultsShown(sheet, { startRow: row, startCol: col, endRow: row, endCol: col })
		} else return

		changes?.content(sheet, { startRow: row, startCol: col, endRow: row, endCol: col })
	}

	// While buildEngineTraced runs: what each shown result the build changed was before it (undefined: none), by sheet
	// and cell, taken at its first change.
	private shownTrace: Map<SheetId, Map<number, ShownResult | undefined>> | null = null

	// buildEngine for an edit that logs what the build shows: what each shown result it changed was before, so only
	// those are compared and logged (never a copy of every sheet's results).
	async buildEngineTraced(changes?: SheetChangeSink): Promise<Map<SheetId, Map<number, ShownResult | undefined>>> {
		const trace = new Map<SheetId, Map<number, ShownResult | undefined>>()

		this.shownTrace = trace

		try {
			await this.buildEngineSliced(changes, this.hostClock())
		} finally {
			this.shownTrace = null
		}

		return trace
	}

	private traceShown(sheet: SheetId, key: number): void {
		const trace = this.shownTrace

		if (trace === null) return

		let map = trace.get(sheet)

		if (map === undefined) {
			map = new Map()
			trace.set(sheet, map)
		}

		if (!map.has(key)) map.set(key, this.shownResults.get(sheet)?.get(key))
	}

	private setShown(sheet: SheetId, row: number, col: number, result: ShownResult): void {
		this.traceShown(sheet, cellKeyOf(row, col))
		this.workbook.changes.resultsShown(sheet, { startRow: row, startCol: col, endRow: row, endCol: col })

		let map = this.shownResults.get(sheet)

		if (map === undefined) {
			map = new Map()
			this.shownResults.set(sheet, map)
		}

		map.set(cellKeyOf(row, col), result)
	}

	dropEngine(): void {
		this.engineDrops++

		// Nothing reads what waits once the session closed.
		if (!this.closed) this.holdBackManual()

		this.engine?.destroy()
		this.engine = null
		this.engineSheets = []
		this.circleEngine = null
	}

	// Where a worksheet goes among the engine's sheets, which keep the workbook's order: after the others before it.
	engineSlot(sheet: SheetId): number {
		const order = new Map(this.workbook.sheets.map((entry, index) => [entry.id, index] as const))
		const at = order.get(sheet) ?? this.workbook.sheets.length
		let slot = 0

		for (const id of this.engineSheets) if (id !== sheet && (order.get(id) ?? Number.POSITIVE_INFINITY) < at) slot++

		return slot
	}

	// A worksheet the live engine holds taken out of it in place (a deletion, an added or copied sheet's undo): what that
	// recalculates, to be stored (apply, syncEngine). Null without a live engine holding it, or one that failed (dropped).
	// What waits for manual calculation is calculated first: of the sheet's own cells nothing is reported after.
	async removeEngineSheet(sheet: SheetId, clock?: SliceClock): Promise<RecalculatedCell[] | null> {
		const engine = this.engine
		const index = this.engineIndex(sheet)

		if (engine === null || index < 0) return null

		await this.releaseHeld(engine, clock)

		if (this.engine !== engine) return null

		// Before the engine recalculates, by its own new order (a failure drops both).
		this.engineSheets.splice(index, 1)

		const results = await this.guardedSliced(() => engine.removeSheetSliced(index, clock))

		return this.engine === engine ? results : null
	}

	// A worksheet put into the live engine in place, empty, where the workbook's order has it (an undone deletion, an
	// added or copied sheet): what that recalculates, to be stored; its cells are given after it (sheetCells). Null
	// without a live engine, or one that failed (dropped).
	async insertEngineSheet(sheet: SheetId, clock?: SliceClock): Promise<RecalculatedCell[] | null> {
		const engine = this.engine
		const entry = this.entry(sheet)

		if (engine === null || entry === undefined || entry.kind !== "worksheet" || entry.model === null) return null
		if (this.engineIndex(sheet) >= 0) return []

		const slot = this.engineSlot(sheet)

		// Before the engine recalculates, as removeEngineSheet.
		this.engineSheets.splice(slot, 0, sheet)

		const results = await this.guardedSliced(() => engine.insertSheetSliced(slot, entry.name, clock))

		return this.engine === engine ? results : null
	}

	// A worksheet the live engine holds moved in place to where the workbook's order now has it: 3-D spans read the
	// sheets now between their ends. What that recalculates, to be stored; null without a live engine holding it, or one
	// that failed (dropped).
	moveEngineSheet(sheet: SheetId): RecalculatedCell[] | null {
		const engine = this.engine
		const from = this.engineIndex(sheet)

		if (engine === null || from < 0) return null

		const to = this.engineSlot(sheet)

		if (to === from) return []

		// Before the engine recalculates, as removeEngineSheet.
		this.engineSheets.splice(to, 0, ...this.engineSheets.splice(from, 1))

		const results = this.guarded(() => engine.moveSheet(from, to))

		return this.engine === engine ? results : null
	}

	// Every cell of a worksheet holding something (a value or a formula), as the engine is given them.
	sheetCells(sheet: SheetId): { row: number; col: number }[] {
		const store = this.model(sheet)?.store as SheetStore | undefined
		const cells: { row: number; col: number }[] = []

		if (store === undefined) return cells

		for (const block of store.blocks) {
			for (let i = 0; i < block.rowCount; i++) {
				const row = block.firstRow + (block.rows[i] ?? 0)

				for (let k = block.rowStarts[i] ?? 0; k < (block.rowStarts[i + 1] ?? 0); k++)
					if (block.kinds[k] !== CellKind.EMPTY || (block.formulas?.[k] ?? -1) >= 0) cells.push({ row, col: block.cols[k] ?? 0 })
			}
		}

		return cells
	}

	// The defined names an edit changed or dropped, upper case: `before` against the workbook's names now.
	changedNames(before: readonly XlsxDefinedName[]): Set<string> {
		const key = (name: XlsxDefinedName): string => `${name.name.toUpperCase()}\n${String(name.sheet)}`
		const after = new Map(this.workbook.definedNames.map(name => [key(name), name.formula]))
		const changed = new Set<string>()

		for (const name of before) if (after.get(key(name)) !== name.formula) changed.add(name.name.toUpperCase())

		// A name added (none of that name and scope before).
		const known = new Set(before.map(key))

		for (const name of this.workbook.definedNames) if (!known.has(key(name))) changed.add(name.name.toUpperCase())

		return changed
	}

	// `names` (upper case) with every defined name whose formula names one of them, through any number of others (Total =
	// SUM(N) changes with N): what reads those is read by the same test of a formula's text. Over-inclusive as that test
	// is (text, not tokens), which costs a recalculation, never a missed one.
	namesReading(names: ReadonlySet<string>): Set<string> {
		const all = new Set(names)
		const defined = this.workbook.definedNames.map(name => ({ name: name.name.toUpperCase(), text: name.formula.toUpperCase() }))

		for (let added = true; added;) {
			added = false

			for (const { name, text } of defined) {
				if (all.has(name)) continue

				for (const known of all) {
					if (!text.includes(known)) continue

					all.add(name)
					added = true

					break
				}
			}
		}

		return all
	}

	// The formula cells whose text names any of `names` (upper case), by sheet: a shared formula's cells tested once on
	// its master's text (a child stores none, and a defined name is not moved with the relative references).
	cellsNaming(names: ReadonlySet<string>): Map<SheetId, { row: number; col: number }[]> {
		const bySheet = new Map<SheetId, { row: number; col: number }[]>()

		if (names.size === 0) return bySheet

		const named = [...names]
		const naming = (text: string): boolean => {
			const upper = text.toUpperCase()

			return named.some(name => upper.includes(name))
		}

		for (const entry of this.workbook.sheets) {
			const store = entry.model?.store as SheetStore | undefined

			if (store === undefined) continue

			const list: { row: number; col: number }[] = []
			const formulas = store.formulas
			const sharedNaming = new Map<number, boolean>()

			for (const block of store.blocks) {
				if (block.formulas === null) continue

				for (let i = 0; i < block.rowCount; i++) {
					for (let k = block.rowStarts[i] ?? 0; k < (block.rowStarts[i + 1] ?? 0); k++) {
						const id = block.formulas[k] ?? -1

						if (id < 0) continue

						const kind = formulas.kind(id)
						let hit: boolean

						if (kind === FormulaKind.SHARED_CHILD || kind === FormulaKind.SHARED_MASTER) {
							const shared = formulas.sharedIndex(id)
							const known = sharedNaming.get(shared)

							if (known === undefined) {
								const master = formulas instanceof FormulaTable ? formulas.master(shared) : id

								hit = naming(master < 0 ? "" : formulas.text(master))
								sharedNaming.set(shared, hit)
							} else hit = known
						} else hit = naming(formulas.text(id))

						if (hit) list.push({ row: block.firstRow + (block.rows[i] ?? 0), col: block.cols[k] ?? 0 })
					}
				}
			}

			if (list.length > 0) bySheet.set(entry.id, list)
		}

		return bySheet
	}

	// After an edit under a live engine changed the workbook's defined names from `before` and the formulas of `cells`
	// (by sheet): the engine given the names as a build would give them (their engine text, a one-cell name's spelling),
	// and those cells and every formula naming a changed name (or a name defined through one) given again. What that
	// recalculates is stored (logged) once, with `earlier` (what the edit's own engine work recalculated): a cell's last
	// result only, never one it gave part-way; with `store` false (an undo or redo, whose log has put back what the edit
	// changed) nothing is, but what differs from the cells is left for Calculate Now (restoredResults). False without a
	// live engine, or where the names cannot change in place (one the engine would now lack, hold as a LAMBDA or alias
	// otherwise): the engine is dropped then.
	syncEngine(
		before: readonly XlsxDefinedName[],
		cells: ReadonlyMap<SheetId, readonly { row: number; col: number }[]>,
		log: CellLog | null,
		changes: SheetChangeSink,
		earlier: readonly RecalculatedCell[] = [],
		store = true
	): boolean {
		const engine = this.engine

		if (engine === null) return false

		const waiting = engine.manualHeld

		// By engine sheet index and cell: the last result each cell gave.
		const results = new Map<string, RecalculatedCell>()
		const add = (list: readonly RecalculatedCell[]): void => {
			for (const result of list) results.set(`${String(result.sheet)},${String(result.row)},${String(result.col)}`, result)
		}

		add(earlier)

		const changed = this.changedNames(before)
		const reading = changed.size === 0 ? changed : this.namesReading(changed)

		if (changed.size > 0) {
			const entries = this.engineSheets.flatMap(id => {
				const entry = this.entry(id)

				return entry === undefined ? [] : [entry]
			})
			const next = this.namesFor(entries)
			const same = <T>(a: ReadonlyMap<string, T> | ReadonlySet<string>, b: ReadonlyMap<string, T> | ReadonlySet<string>): boolean =>
				a.size === b.size &&
				[...a.keys()].every(key => (a instanceof Map && b instanceof Map ? b.get(key) === a.get(key) : b.has(key)))

			if (
				entries.length !== this.engineSheets.length ||
				!same(next.unknown, this.unknownNames) ||
				!same(next.lambdas, this.lambdaNames) ||
				!same(next.aliases, this.builtAliases)
			) {
				// What the engine calculated and no cell shows yet still waits for Calculate Now.
				this.restoredResults([...results.values()])
				this.dropEngine()

				return false
			}

			const keyOf = (name: string, scope: number | undefined): string => `${String(scope ?? -1)}|${name.toUpperCase()}`
			const given = next.names.filter(entry => reading.has(entry.upper)).map(entry => entry.name)
			const kept = new Set(given.map(entry => keyOf(entry.name, entry.scope)))
			const removed: { name: string; scope: number | undefined }[] = []

			for (const name of before) {
				const upper = name.name.toUpperCase()
				const scope = name.sheet === null ? undefined : this.engineIndex(name.sheet)

				// A name of a sheet the engine no longer holds went with it.
				if (!changed.has(upper) || scope === -1) continue

				const engineName = this.builtAliases.get(upper) ?? name.name

				if (!kept.has(keyOf(engineName, scope))) removed.push({ name: engineName, scope })
			}

			add(this.guarded(() => engine.setNames(given, removed)))

			if (this.engine !== engine) return false

			// A one-cell name spelled as its cell where it now is in the formulas given from here on, as a build spells it.
			const spelled = new Map(this.nameAliases)
			const spelledCells = new Set(this.builtCells)

			for (const upper of reading) {
				const spelling = next.spelled.get(upper)
				const alias = next.aliases.get(upper)

				if (spelling !== undefined && spelling !== alias) {
					spelled.set(upper, spelling)
					spelledCells.add(upper)
				} else {
					spelledCells.delete(upper)

					if (alias === undefined) spelled.delete(upper)
					else spelled.set(upper, alias)
				}
			}

			this.nameAliases = spelled
			this.builtCells = spelledCells
			this.setPositional(next.positional)
		}

		const all = new Map<SheetId, { row: number; col: number }[]>()

		for (const [sheet, list] of cells) all.set(sheet, [...list])

		for (const [sheet, list] of this.cellsNaming(reading)) {
			const known = all.get(sheet)

			if (known === undefined) all.set(sheet, list)
			else appendAll(known, list)
		}

		for (const [sheet, list] of all) {
			add(this.recalculated(sheet, list))

			if (this.engine !== engine) return false
		}

		if (!store && !waiting && engine.manualHeld) {
			// Values alone put back stay uncalculated in the engine: calculated, they wait only where a result differs.
			add(this.guarded(() => engine.releaseManualNow()))

			if (this.engine !== engine) return false
		}

		if (store) this.apply([...results.values()], log, changes)
		else this.restoredResults([...results.values()])

		return true
	}

	// The engine circularChange last answered, its version then, whether one ever did, and the cells last reported.
	private circleEngine: FormulaEngine | null = null
	private circleVersion = 0
	private circleAsked = false
	private circleCells: readonly SheetCell[] = []

	// The workbook's circular references (FormulaEngine.circularChange), when they changed since last asked: the first
	// cell of each sheet on one, and whether a circle was made that was not one before. Without an engine nothing is
	// calculated, so nothing changed; one built again finds the circles that were there, and none of them is new.
	circularReferences(): { readonly cells: readonly SheetCell[]; readonly introduced: boolean } | null {
		const engine = this.engine

		if (engine === null) return null

		const rebuilt = engine !== this.circleEngine && this.circleAsked

		if (engine !== this.circleEngine) {
			this.circleEngine = engine
			this.circleVersion = 0
			this.circleAsked = true
		}

		const change = engine.circularChange(this.circleVersion)

		if (change === null) return null

		this.circleVersion = change.version

		const cells = change.cells.flatMap(cell => {
			const sheet = this.engineSheets[cell.sheet]

			return sheet === undefined ? [] : [{ sheet, row: cell.row, col: cell.col }]
		})
		const known = (cell: SheetCell): boolean =>
			this.circleCells.some(entry => entry.sheet === cell.sheet && entry.row === cell.row && entry.col === cell.col)
		const same = cells.length === this.circleCells.length && cells.every(known)
		const introduced = change.introduced && !(rebuilt && cells.every(known))

		if (same && !introduced) return null

		this.circleCells = cells

		return { cells, introduced }
	}

	// Whether a hidden row is hidden by a filter (in the body of a filter that filters something): set by the filter
	// feature. Without it every hidden row reads as hidden by hand.
	filteredRow: ((sheet: SheetId, row: number) => boolean) | null = null

	// A row as SUBTOTAL and AGGREGATE read it: 0 shown, 1 hidden by hand, 2 hidden by a filter.
	// A cell's formula as the formula bar shows it (Shown.input), or null for a cell without one: what FORMULATEXT gives.
	private formulaInput(sheet: SheetId | undefined, row: number, col: number): string | null {
		const model = sheet === undefined ? null : this.model(sheet)

		if (model === null) return null

		const store = model.store as SheetStore
		const slot = store.locate(row, col)
		const formula = slot < 0 ? -1 : store.formula(slot)

		return formula < 0 ? null : localizedInput(`=${this.shownFormulaText(model, formula, row, col)}`, this.ownSettings.locale)
	}

	private rowState(sheet: SheetId | undefined, row: number): number {
		const model = sheet === undefined ? null : this.model(sheet)

		if (sheet === undefined || model === null) return 0

		const store = model.store as SheetStore
		const block = store.blocks[store.blockOf(row)]
		const index = block?.rowIndex(row) ?? -1
		const flags = block !== undefined && index >= 0 ? (block.rowFlags[index] ?? 0) : (rowRunAt(model.rowRuns, row)?.flags ?? 0)

		if ((flags & RowFlag.HIDDEN) === 0) return 0

		return this.filteredRow?.(sheet, row) === true ? 2 : 1
	}

	// Before an edit that hides or shows rows, moves cells, rows or columns, or clears cells: the engine built from the
	// cells as they stand (all sheets ready, a workbook with formulas) when none is live, an earlier edit having dropped
	// it, so the edit is what it recalculates.
	async engineBeforeRows(changes: SheetChangeSink): Promise<void> {
		if (this.engine !== null || !this.allReady || !this.hasFormulas) return

		await this.loadTables()

		if (!this.closed && this.engine === null) await this.buildEngineSliced(changes, this.hostClock())
	}

	// Rows were hidden or shown: SUBTOTAL and AGGREGATE calculated again, their results stored as recalculate stores
	// them (logged first).
	rowsChanged(log: CellLog | null, changes: SheetChangeSink): void {
		const engine = this.engine

		if (engine !== null)
			this.apply(
				this.guarded(() => engine.rowsChanged()),
				log,
				changes
			)
	}

	// The cells holding INDIRECT, by sheet, as the engine last calculated them (none without one).
	indirectCells(): Map<SheetId, { row: number; col: number }[]> {
		const bySheet = new Map<SheetId, { row: number; col: number }[]>()

		for (const cell of this.engine?.indirectCells() ?? []) {
			const sheet = this.engineSheets[cell.sheet]

			if (sheet === undefined) continue

			const list = bySheet.get(sheet)

			if (list === undefined) bySheet.set(sheet, [{ row: cell.row, col: cell.col }])
			else list.push({ row: cell.row, col: cell.col })
		}

		return bySheet
	}

	// What reads `cells` (by sheet), directly or through others, whose stored result is not what the engine now gives,
	// and the array formulas among them (a first cell's result may hold while what it spills changed). For an engine
	// built again after an edit: setting a cell on it reports that cell only, never what reads it, as the engine already
	// holds the new values. A result the engine cannot give (a circle, an unsupported value) is left as at build.
	staleReaders(cells: ReadonlyMap<SheetId, readonly { row: number; col: number }[]>): Map<SheetId, { row: number; col: number }[]> {
		const bySheet = new Map<SheetId, { row: number; col: number }[]>()
		const engine = this.engine

		if (engine === null) return bySheet

		const seeds: { sheet: number; row: number; col: number }[] = []

		for (const [sheet, list] of cells) {
			const index = this.engineIndex(sheet)

			if (index >= 0) for (const cell of list) seeds.push({ sheet: index, row: cell.row, col: cell.col })
		}

		for (const cell of engine.dependents(seeds)) {
			const sheet = this.engineSheets[cell.sheet]
			const model = sheet === undefined ? null : this.model(sheet)

			if (sheet === undefined || model === null) continue

			const store = model.store as SheetStore
			const slot = store.locate(cell.row, cell.col)
			const formula = slot < 0 ? -1 : store.formula(slot)

			if (formula < 0) continue

			if (store.formulas.kind(formula) !== FormulaKind.ARRAY) {
				const result = { ...cell, ...engine.result(cell.sheet, cell.row, cell.col) }

				if ((FormulaEngine.unsupported(result.value) && !this.shownFailure(result)) || this.holdsResult(sheet, result)) continue
			}

			const list = bySheet.get(sheet)

			if (list === undefined) bySheet.set(sheet, [{ row: cell.row, col: cell.col }])
			else list.push({ row: cell.row, col: cell.col })
		}

		return bySheet
	}

	// Cells of a sheet merged or unmerged: its dynamic arrays calculated again (a merged cell is in the way of one),
	// their results stored (logged).
	spillsChanged(sheet: SheetId, log: CellLog | null, changes: SheetChangeSink): void {
		const engine = this.engine
		const index = this.engineIndex(sheet)

		if (engine !== null && index >= 0)
			this.apply(
				this.guarded(() => engine.spillsChanged(index)),
				log,
				changes
			)
	}

	// spillsChanged for cells an undo or redo merged or unmerged, before it puts back the cells of its log: that has every
	// result, but where some may wait for Calculate Now (restoredResults, once those cells are back).
	spillsRestored(sheet: SheetId): () => void {
		const engine = this.engine
		const index = this.engineIndex(sheet)

		if (engine === null || index < 0) return () => undefined

		const results = this.guarded(() => engine.spillsChanged(index))

		return () => this.restoredResults(results)
	}

	// The rows of an edit hidden or shown again by its undo or redo: the engine calculates SUBTOTAL and AGGREGATE again
	// (giving what it gave then), and the results the edit stored come back from its log. An edit made with no engine
	// logged none: what the engine now gives is stored.
	rowsRestored(log: CellLog, which: "before" | "after", changes: SheetChangeSink): void {
		this.notedRestored(log, which, changes, engine => engine.rowsChanged())
	}

	// The pivot tables changed: GETPIVOTDATA calculated again, its results stored as recalculate stores them (logged
	// first).
	pivotsChanged(log: CellLog | null, changes: SheetChangeSink): void {
		const engine = this.engine

		if (engine !== null)
			this.apply(
				this.guarded(() => engine.pivotsChanged()),
				log,
				changes
			)
	}

	// pivotsChanged's results undone or redone, as rowsRestored restores rowsChanged's.
	pivotsRestored(log: CellLog, which: "before" | "after", changes: SheetChangeSink): void {
		this.notedRestored(log, which, changes, engine => engine.pivotsChanged())
	}

	private notedRestored(
		log: CellLog,
		which: "before" | "after",
		changes: SheetChangeSink,
		again: (engine: FormulaEngine) => RecalculatedCell[]
	): void {
		const engine = this.engine
		const results = engine === null ? [] : this.guarded(() => again(engine))

		if (log.size === 0) {
			this.apply(results, null, changes)

			return
		}

		this.restoreLog(log, which)

		for (let i = 0; i < log.size; i++) {
			const row = log.rows[i] ?? 0
			const col = log.cols[i] ?? 0

			changes.content(log.sheets[i] ?? 0, { startRow: row, startCol: col, endRow: row, endCol: col })
		}
	}

	// Gives the engine the cells as they now stand, and stores what it recalculated in the formula cells it
	// names (logged first). Without an engine, nothing.
	recalculate(sheet: SheetId, cells: readonly { row: number; col: number }[], log: CellLog | null, changes: SheetChangeSink): void {
		const engine = this.engine
		const model = this.model(sheet)
		const index = this.engineIndex(sheet)

		if (engine === null || model === null || index < 0 || cells.length === 0) return

		this.apply(this.recalculated(sheet, cells), log, changes)
	}

	// recalculate's results, not stored.
	private recalculated(sheet: SheetId, cells: readonly { row: number; col: number }[]): RecalculatedCell[] {
		const engine = this.engine
		const model = this.model(sheet)
		const index = this.engineIndex(sheet)

		if (engine === null || model === null || index < 0 || cells.length === 0) return []

		const results = this.guarded(() =>
			engine.set(
				index,
				cells.map(cell => this.engineCell(model, cell.row, cell.col))
			)
		)

		return [...results, ...this.staleAlone(() => cellAreas(sheet, cells), results)]
	}

	// Stores what the engine recalculated for the cells of `areas` of `sheet` (given to it apart from recalculate: in
	// parts, its evaluation held between them), as recalculate does.
	applyRecalculated(
		sheet: SheetId,
		areas: readonly SheetRange[],
		results: readonly RecalculatedCell[],
		log: CellLog | null,
		changes: SheetChangeSink
	): void {
		this.apply([...results, ...this.staleAlone(() => areas.map(area => ({ sheet, ...area })), results)], log, changes)
	}

	// apply in parts of WRITE_SLICE results, yielding between them once the clock's slice is up.
	async applySliced(
		results: readonly RecalculatedCell[],
		log: CellLog | null,
		changes: SheetChangeSink,
		clock: SliceClock | undefined
	): Promise<void> {
		const now = this.calculable(results, log)

		if (clock === undefined || now.length <= WRITE_SLICE) {
			this.applyNow(now, log, changes)

			return
		}

		for (let start = 0; start < now.length; start += WRITE_SLICE) {
			this.applyNow(now.slice(start, start + WRITE_SLICE), log, changes)

			if (clock.due) await clock.pause()
		}
	}

	// applyRecalculated in parts of WRITE_SLICE results, yielding between them once the clock's slice is up (a large
	// spill). Each result names its own cell, so the parts may go in any order.
	async applyRecalculatedSliced(
		sheet: SheetId,
		cells: readonly { row: number; col: number }[],
		results: readonly RecalculatedCell[],
		log: CellLog | null,
		changes: SheetChangeSink,
		clock: SliceClock | undefined
	): Promise<void> {
		const all = this.calculable([...results, ...this.staleAlone(() => cellAreas(sheet, cells), results)], log)

		if (clock === undefined || all.length <= WRITE_SLICE) {
			this.applyNow(all, log, changes)

			return
		}

		for (let start = 0; start < all.length; start += WRITE_SLICE) {
			this.applyNow(all.slice(start, start + WRITE_SLICE), log, changes)

			if (clock.due) await clock.pause()
		}
	}

	// guarded for engine work in parts (a sliced structure edit).
	async guardedSliced(work: () => Promise<RecalculatedCell[]>): Promise<RecalculatedCell[]> {
		try {
			return await work()
		} catch {
			this.dropEngine()

			return []
		}
	}

	// Runs engine work; should the engine fail part-way it is dropped (built again from the cells when next needed).
	guarded(work: () => RecalculatedCell[]): RecalculatedCell[] {
		try {
			return work()
		} catch {
			this.dropEngine()

			return []
		}
	}

	// Stores recalculated results in their formula cells. A result the engine failed on itself keeps the file's
	// stored one; with none stored, it is shown, the cell keeps no result and Excel is asked to recalculate. Under
	// manual calculation only what the edit wrote itself is stored, automatic except tables all but data tables'
	// results (calculable).
	apply(results: readonly RecalculatedCell[], log: CellLog | null, changes: SheetChangeSink): void {
		this.applyNow(this.calculable(results, log), log, changes)
	}

	// --- Manual calculation ---

	// Results manual calculation holds back, by sheet and cell (cellKeyOf): the latest the engine gave for each. The
	// engine itself holds value edits uncalculated (FormulaEngine.setManual); results come here only from a call that
	// calculated them anyway (a formula entered, rows inserted). A sheet taken out keeps its own, for its undo.
	private readonly pendingCalc = new Map<SheetId, Map<number, RecalculatedCell>>()
	// While Calculate Now stores what was held back.
	private calculatingNow = false
	// The cells Calculate Now wrote results into and what it wrote, by sheet and cell (cellKeyOf), the latest of each:
	// no undo takes those back. Recorded while recordingCalculated, for the source's sheets alone (ids below
	// sourceSheetEnd): a sheet an edit added is gone again whenever every edit is undone.
	private readonly calculatedCells = new Map<SheetId, Map<number, CellState>>()
	private recordingCalculated = false
	// A deletion of rows or columns took recorded cells out: their undo puts them back with what Calculate Now wrote,
	// unrecorded, so a result it stored may be held anywhere from then on.
	private calculatedDropped = false
	private readonly sourceSheetEnd: number
	// The data tables of a sheet's formulas (their ids), by the sheet's formula table, as far as it was read.
	private readonly dataTables = new WeakMap<object, { read: number; readonly ids: number[] }>()

	// When the workbook calculates (calcPr calcMode, §18.2.2).
	get calcMode(): SheetCalcMode {
		return this.workbook.calc.mode
	}

	// The workbook calculates only when asked (calcPr calcMode="manual", §18.2.2; LibreOffice's AutoCalculate off).
	get manualCalc(): boolean {
		return this.workbook.calc.mode === "manual"
	}

	// Whether results wait for Calculate Now (Excel's "Calculate" in the status bar).
	get calcPending(): boolean {
		if (this.engine?.manualHeld === true) return true

		for (const [sheet, cells] of this.pendingCalc) if (cells.size > 0 && this.entry(sheet) !== undefined) return true

		return false
	}

	// Whether results may wait for Calculate Now: what an undo or redo recalculates is compared then (restoredResults).
	get holdsResults(): boolean {
		return this.workbook.calc.mode !== "auto"
	}

	// Of an edit's results, those stored now. Under manual calculation an edit calculates the formulas it wrote itself
	// and what they spill (as Excel calculates a formula as it is entered); every other result is held back, its cell
	// showing what it showed, until Calculate Now. Automatic except tables (calcMode="autoNoTable") holds back data
	// tables' results and what reads them (withoutTables).
	private calculable(results: readonly RecalculatedCell[], log: CellLog | null): readonly RecalculatedCell[] {
		const mode = this.workbook.calc.mode

		if (mode === "auto" || this.calculatingNow || results.length === 0) return results

		const direct = (result: RecalculatedCell): boolean => {
			const sheet = this.engineSheets[result.sheet]

			return sheet !== undefined && log !== null && log.isDirect(sheet, result.row, result.col)
		}

		if (mode === "autoNoTable") return this.withoutTables(results, direct)

		// What the edit's own dynamic arrays spill over, now and before: engine sheet index and bounds.
		const spills: { sheet: number; startRow: number; startCol: number; endRow: number; endCol: number }[] = []

		for (const result of results) {
			if (result.spilled === true || result.spill === undefined || !direct(result)) continue

			const sheet = this.engineSheets[result.sheet]
			const store = sheet === undefined ? null : ((this.model(sheet)?.store as SheetStore | undefined) ?? null)
			const slot = store === null ? -1 : store.locate(result.row, result.col)
			const formula = store === null || slot < 0 ? -1 : store.formula(slot)
			const ref = store === null || formula < 0 ? null : store.formulas.formula(formula).ref

			spills.push({
				sheet: result.sheet,
				startRow: result.row,
				startCol: result.col,
				endRow: Math.max(result.row + result.spill.rows - 1, ref?.endRow ?? 0),
				endCol: Math.max(result.col + result.spill.cols - 1, ref?.endCol ?? 0)
			})
		}

		const now: RecalculatedCell[] = []

		for (const result of results) {
			const sheet = this.engineSheets[result.sheet]

			if (sheet === undefined) continue

			const key = cellKeyOf(result.row, result.col)
			const own =
				result.spilled === true
					? spills.some(
							spill =>
								spill.sheet === result.sheet &&
								result.row >= spill.startRow &&
								result.row <= spill.endRow &&
								result.col >= spill.startCol &&
								result.col <= spill.endCol
						)
					: direct(result)

			if (own) {
				this.pendingCalc.get(sheet)?.delete(key)
				now.push(result)
			} else this.holdBack(sheet, key, result)
		}

		return now
	}

	// Of results, those not of a data table's cells nor of a formula reading one held back, directly, through others or
	// through a reference made as it calculates (INDIRECT, OFFSET): those are held back for Calculate Now, so what reads
	// a table calculates with the results it shows, as Excel's do.
	// A formula the edit wrote itself (`direct`) is stored, as manual calculation stores it.
	private withoutTables(
		results: readonly RecalculatedCell[],
		direct: (result: RecalculatedCell) => boolean
	): readonly RecalculatedCell[] {
		const tables = new Map<SheetId, readonly SheetRange[]>()
		const rangesOf = (sheet: SheetId): readonly SheetRange[] => {
			let ranges = tables.get(sheet)

			if (ranges === undefined) {
				ranges = this.dataTableRanges(sheet)
				tables.set(sheet, ranges)
			}

			return ranges
		}
		const inTable = (sheet: SheetId, row: number, col: number): boolean =>
			rangesOf(sheet).some(range => row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol)
		const now: RecalculatedCell[] = []

		for (const result of results) {
			const sheet = this.engineSheets[result.sheet]

			if (sheet === undefined) continue

			const key = cellKeyOf(result.row, result.col)

			if (inTable(sheet, result.row, result.col)) this.holdBack(sheet, key, result)
			else {
				this.pendingCalc.get(sheet)?.delete(key)
				now.push(result)
			}
		}

		const engine = this.engine

		if (now.length === 0 || engine === null) return now

		// The table cells held back, this edit's or an earlier one's: the engine holds their new results.
		const held: { sheet: number; row: number; col: number }[] = []

		for (const [id, cells] of this.pendingCalc) {
			const index = this.engineIndex(id)

			if (index < 0) continue

			for (const key of cells.keys()) {
				const row = Math.floor(key / SHEET_MAX_COLS)
				const col = key % SHEET_MAX_COLS

				if (inTable(id, row, col)) held.push({ sheet: index, row, col })
			}
		}

		if (held.length === 0) return now

		const reading = new Set(engine.readers(held).map(cell => `${String(cell.sheet)},${String(cell.row)},${String(cell.col)}`))

		if (reading.size === 0) return now

		return now.filter(result => {
			const sheet = this.engineSheets[result.sheet]

			if (
				sheet === undefined ||
				direct(result) ||
				!reading.has(`${String(result.sheet)},${String(result.row)},${String(result.col)}`)
			)
				return true

			this.holdBack(sheet, cellKeyOf(result.row, result.col), result)

			return false
		})
	}

	// The results ranges of a sheet's data tables. Formulas are only added to a sheet's table: those read once are not
	// read again; a data table no cell holds any longer (cleared, written over) has no range.
	private dataTableRanges(sheet: SheetId): readonly SheetRange[] {
		const store = (this.model(sheet)?.store as SheetStore | undefined) ?? null

		if (store === null) return []

		const formulas = store.formulas
		let known = this.dataTables.get(formulas)

		if (known === undefined) {
			known = { read: 0, ids: [] }
			this.dataTables.set(formulas, known)
		}

		for (; known.read < formulas.length; known.read++)
			if (formulas.kind(known.read) === FormulaKind.DATA_TABLE) known.ids.push(known.read)

		const ranges: SheetRange[] = []

		for (const id of known.ids) {
			const ref = formulas.ref(id)

			if (ref !== null && store.formula(store.locate(ref.startRow, ref.startCol)) === id) ranges.push(ref)
		}

		return ranges
	}

	// For a cell a formula elsewhere fills (what a dynamic array spills, a legacy block's or a data table's cells but the
	// first), the cell of that formula; null for any other. Its value is that formula's, never a constant given to the
	// engine.
	fillingCells(sheet: SheetId): (row: number, col: number) => { readonly row: number; readonly col: number } | null {
		const model = this.model(sheet)

		if (model === null) return () => null

		const store = model.store as SheetStore
		const known = this.filling.get(sheet)
		const find = known?.store === store && known.version === store.version ? known.find : rangeFinder(arrayRefs(model))

		this.filling.set(sheet, { store, version: store.version, find })

		return (row, col) => {
			const range = find(row, col)

			return range === null || (row === range.startRow && col === range.startCol)
				? null
				: { row: range.startRow, col: range.startCol }
		}
	}

	// What finds the ranges of a sheet's arrays and data tables (fillingCells), by its store's version.
	private readonly filling = new Map<SheetId, { store: SheetStore; version: number; find: ReturnType<typeof rangeFinder> }>()

	// What value edits left waiting for manual calculation, calculated before the engine goes (the next one is built
	// from the cells, calculated) and held back for Calculate Now. An engine that fails to leaves them as they show.
	private holdBackManual(): void {
		const engine = this.engine

		if (engine?.manualHeld !== true) return

		let released: RecalculatedCell[]

		try {
			released = engine.releaseManualNow()
		} catch {
			return
		}

		for (const result of released) {
			const at = this.engineSheets[result.sheet]

			if (at !== undefined) this.holdBack(at, cellKeyOf(result.row, result.col), result)
		}
	}

	// What value edits left waiting for manual calculation, calculated and held back with the rest.
	private async releaseHeld(engine: FormulaEngine, clock: SliceClock | undefined): Promise<void> {
		for (const result of await this.guardedSliced(() => engine.releaseManual(clock))) {
			const at = this.engineSheets[result.sheet]

			if (at !== undefined) this.holdBack(at, cellKeyOf(result.row, result.col), result)
		}
	}

	// Under manual calculation, what the engine recalculated as an undo or redo gave it cells put back, left for Calculate
	// Now where the cells hold something else: the step's log knows nothing of what Calculate Now stored or took back
	// since the edit. Automatic except tables, a data table's results and what reads them alone. Automatic, the log has
	// every result.
	restoredResults(results: readonly RecalculatedCell[]): void {
		if (!this.holdsResults) return

		const differ: RecalculatedCell[] = []
		const missing = new Map<SheetId, RecalculatedCell[]>()

		for (const given of results) {
			const sheet = this.engineSheets[given.sheet]

			if (sheet === undefined || given.stale === true) continue

			const result = this.clearingLeft(sheet, given)
			const key = cellKeyOf(result.row, result.col)

			// Shown already: what an edit since taken back left is no result of the cell any more.
			if (this.showsRestored(sheet, result)) {
				this.pendingCalc.get(sheet)?.delete(key)

				// An array's cell may show its value beside cells it is to spill over, cleared before.
				if (this.manualCalc && result.spill !== undefined) {
					const cells = missing.get(sheet) ?? []

					missing.set(sheet, cells)
					this.spillsMissing(sheet, { ...result, spill: result.spill }, cells)
				}
			} else if (this.manualCalc) this.holdBack(sheet, key, result)
			else differ.push(result)
		}

		for (const [sheet, cells] of missing) for (const cell of cells) this.holdBack(sheet, cellKeyOf(cell.row, cell.col), cell)

		if (differ.length > 0) this.withoutTables(differ, () => false)
	}

	// How often Calculate Now has stored results.
	calculations = 0

	// Where results may wait for Calculate Now, after an undo or redo put a sheet's cells back as they were
	// (StoreSnapshot): what it stored since (its count then: `calculations`) went with the cells it was in, and the engine,
	// which calculated it already, reports none of it. What the cells do not show waits again; a data table's cells do only
	// with `tables` (the engine may have no result of one whose cells an earlier edit took from it).
	snapshotRestored(sheet: SheetId, calculations: number, tables = true): void {
		const engine = this.engine
		const store = this.model(sheet)?.store as SheetStore | undefined
		const index = this.engineIndex(sheet)

		if (!this.holdsResults || engine === null || store === undefined || index < 0) return

		const results: RecalculatedCell[] = []

		// What arrays gone from their cells left there is to clear, calculated since or not.
		for (const range of this.leftBehind.get(sheet)?.ranges.values() ?? [])
			store.forEachCell(range, (row, col) => {
				if (this.showsLeft(sheet, row, col))
					results.push({ sheet: index, row, col, ...engine.result(index, row, col), spilled: true })
			})

		if (calculations === this.calculations) {
			this.restoredResults(results)

			return
		}

		const spills = new Map(engine.spillsOf(index).map(({ row, col, size }) => [cellKeyOf(row, col), size]))

		store.forEachCell({ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 }, (row, col, slot) => {
			const formula = store.formula(slot)

			if (formula < 0 || (!tables && store.formulas.kind(formula) === FormulaKind.DATA_TABLE)) return

			const spill = spills.get(cellKeyOf(row, col))
			const result = { sheet: index, row, col, ...engine.result(index, row, col) }

			// What the engine cannot give leaves the stored result.
			if (FormulaEngine.unsupported(result.value) && spill === undefined && !this.shownFailure(result)) return
			if (spill === undefined) {
				results.push(result)

				return
			}

			results.push({ ...result, spill })

			for (const at of engine.spilledPast(index, row, col, { rows: 1, cols: 1 }))
				results.push({ sheet: index, ...at, ...engine.result(index, at.row, at.col), spilled: true })
		})
		this.restoredResults(results)
	}

	// Whether a cell put back holds its result, a dynamic array's over the range it spills over. The engine reports the
	// values it was given too: a cell of one has no result to wait for.
	private showsRestored(sheet: SheetId, result: RecalculatedCell): boolean {
		const model = this.model(sheet)

		if (model === null) return false

		const store = model.store as SheetStore
		const slot = store.locate(result.row, result.col)

		if (result.spilled === true) {
			// What a spill no longer reaches is empty.
			if (result.value === null) return slot < 0 || (store.kind(slot) === CellKind.EMPTY && store.formula(slot) < 0)

			return slot >= 0 && this.holdsValue(sheet, model, slot, result)
		}

		const formula = slot < 0 ? -1 : store.formula(slot)

		if (formula < 0) return true

		const ref = store.formulas.ref(formula)

		return (
			this.showsResult(sheet, model, slot, result) &&
			(result.spill === undefined ||
				(ref !== null &&
					ref.endRow - ref.startRow + 1 === result.spill.rows &&
					ref.endCol - ref.startCol + 1 === result.spill.cols))
		)
	}

	// The engine's result for a cell showing what an array gone from its cell left there (leftBehind): one to clear.
	private clearingLeft(sheet: SheetId, result: RecalculatedCell): RecalculatedCell {
		return result.spilled !== true && this.showsLeft(sheet, result.row, result.col) ? { ...result, spilled: true } : result
	}

	// A result left for Calculate Now.
	private holdBack(sheet: SheetId, key: number, result: RecalculatedCell): void {
		let cells = this.pendingCalc.get(sheet)

		if (cells === undefined) {
			cells = new Map()
			this.pendingCalc.set(sheet, cells)
		}

		cells.set(key, this.clearingLeft(sheet, result))
	}

	// Calculate Now (F9; `sheet`: Calculate Sheet, Shift+F9): what manual calculation held back stored, read from the
	// engine as it stands, and volatile functions (RAND, NOW) calculated again, as Excel does at F9 in either mode.
	// Not undoable, as in Excel. `tables` false: data tables' results stay held back (switching to automatic except
	// tables).
	async calculateNow(sheet: SheetId | undefined, changes: SheetChangeSink, clock?: SliceClock, tables = true): Promise<void> {
		const engine = this.engine

		if (engine === null) return

		// Calculate Sheet stores one sheet's.
		await this.releaseHeld(engine, clock)

		if (this.engine !== engine) return

		this.calculations++

		for (const marks of [this.writtenOver, this.leftBehind, this.shownSpills])
			if (sheet === undefined) marks.clear()
			else marks.delete(sheet)

		const calculating = this.calculatingNow

		const results: RecalculatedCell[] = []

		for (const [id, cells] of this.pendingCalc) {
			if ((sheet !== undefined && id !== sheet) || this.entry(id) === undefined) continue

			const index = this.engineIndex(id)

			if (index >= 0) {
				for (const [key, result] of cells) {
					const row = Math.floor(key / SHEET_MAX_COLS)
					const col = key % SHEET_MAX_COLS
					// What the engine gives now replaces the value held back with its error flag.
					const { value: _value, error: _error, ...rest } = result

					const now = { ...rest, sheet: index, row, col, ...engine.result(index, row, col) }

					results.push(now)

					if (now.spill !== undefined) this.spillsMissing(id, { ...now, spill: now.spill }, results, cells)
				}
			}

			this.pendingCalc.delete(id)
		}

		const volatile = this.guarded(() => engine.recalculateVolatile())

		this.calculatingNow = calculating || tables

		const recording = this.recordingCalculated

		this.recordingCalculated = true

		try {
			await this.applySliced([...results, ...volatile], null, changes, clock)
		} finally {
			this.calculatingNow = calculating
			this.recordingCalculated = recording
		}
	}

	// Adds what the cells of a dynamic array at `row`, `col`, spilling over `size` now, do not show and no result is held back
	// for (`waiting`): of what it spilled and an undo put back or took away, the engine reports what changes in it alone. Past
	// `size`, only cells the engine holds empty.
	private spillsMissing(
		sheet: SheetId,
		{ row, col, spill, ...at }: RecalculatedCell & { readonly spill: SpillSize },
		results: RecalculatedCell[],
		waiting?: ReadonlyMap<number, RecalculatedCell>
	): void {
		const engine = this.engine
		const store = this.model(sheet)?.store as SheetStore | undefined
		const ref = store?.formulas.ref(store.formula(store.locate(row, col))) ?? null

		if (engine === null || store === undefined || ref === null) return

		const inside = (r: number, c: number): boolean => r < row + spill.rows && c < col + spill.cols
		const check = (r: number, c: number): void => {
			if ((r === row && c === col) || waiting?.get(cellKeyOf(r, c))?.spilled === true) return

			const result = { sheet: at.sheet, row: r, col: c, ...engine.result(at.sheet, r, c), spilled: true as const }

			if ((inside(r, c) || result.value === null) && !this.showsRestored(sheet, result)) results.push(result)
		}

		for (let r = row; r < row + spill.rows; r++) for (let c = col; c < col + spill.cols; c++) check(r, c)

		// Of its range past that, the cells there are.
		store.forEachCell(ref, (r, c) => {
			if (!inside(r, c)) check(r, c)
		})
	}

	// Under manual calculation with calcPr calcOnSave (Excel's default, §18.2.2), what waits is calculated before a save,
	// as Excel does: the file then holds every result as calculated. Whether it calculated.
	async calculateBeforeSave(changes: SheetChangeSink, slicing?: Slicing): Promise<boolean> {
		const calc = this.workbook.calc

		if (calc.mode !== "manual" || !calc.calcOnSave || !this.calcPending) return false

		await this.calculateNow(undefined, changes, slicing === undefined ? undefined : sliceClock(slicing))

		return true
	}

	// Whether numbers are calculated as their cells show them (calcPr fullPrecision="0").
	get displayedPrecision(): boolean {
		return !this.workbook.calc.fullPrecision
	}

	// Switches precision as displayed (calcPr fullPrecision) and calculates every formula again under it: what each
	// shows is what it calculates with from now on. The numbers the cells hold the caller rounds (Excel rounds them
	// for good as the option is set).
	async setDisplayedPrecision(displayed: boolean, changes: SheetChangeSink, clock?: SliceClock): Promise<boolean> {
		const calc = this.workbook.calc

		if (displayed === !calc.fullPrecision) return false

		this.workbook.calc = { ...calc, fullPrecision: !displayed }
		this.workbook.changes.workbookSection("calcPr")
		changes.state?.()

		const engine = this.engine

		// An engine built from here on takes the setting.
		if (engine === null) return true

		engine.setDisplayed(this.displayedNumbers(index => this.engineSheets[index]))

		for (const entry of this.worksheets()) {
			const model = entry.model
			const index = this.engineIndex(entry.id)

			if (model === null || index < 0) continue

			const cells = this.precisionCells(model).cells

			if (cells.length === 0) continue

			const results = await this.guardedSliced(async () => {
				engine.holdEvaluation()

				for (let start = 0; start < cells.length; start += ENGINE_SLICE) {
					engine.set(
						index,
						cells.slice(start, start + ENGINE_SLICE).map(cell => this.engineCell(model, cell.row, cell.col))
					)

					if (clock?.due === true) await clock.pause()
				}

				return await engine.releaseEvaluation(true, clock)
			})

			if (this.engine !== engine) return true

			await this.applySliced(results, null, changes, clock)
		}

		return true
	}

	// The cells of a sheet precision as displayed changes, read straight from the store's blocks: its formulas, and its
	// numbers its cell's format shows otherwise (`numbers`: each as shown), but those a formula elsewhere fills in, given
	// with it.
	precisionCells(model: XlsxSheetModel): {
		readonly cells: { row: number; col: number }[]
		readonly numbers: { row: number; col: number; style: number; value: number }[]
	} {
		const store = model.store as SheetStore
		const fills = this.fillingCells(model.id)
		const cells: { row: number; col: number }[] = []
		const numbers: { row: number; col: number; style: number; value: number }[] = []

		for (const block of store.blocks) {
			for (let i = 0; i < block.rowCount; i++) {
				const row = block.firstRow + (block.rows[i] ?? 0)
				const end = block.rowStarts[i + 1] ?? 0

				for (let k = block.rowStarts[i] ?? 0; k < end; k++) {
					const col = block.cols[k] ?? 0

					if ((block.formulas?.[k] ?? -1) >= 0) {
						cells.push({ row, col })

						continue
					}

					if (block.kinds[k] !== CellKind.NUMBER) continue

					const style = block.styles[k] ?? 0
					const value = block.values[k] ?? 0
					const shown = displayedNumber(this.styles.numFmt(style), value)

					if (shown === value || fills(row, col) !== null) continue

					cells.push({ row, col })
					numbers.push({ row, col, style, value: shown })
				}
			}
		}

		return { cells, numbers }
	}

	// Switches when the workbook calculates (calcPr calcMode). From manual to automatic, what was held back is calculated
	// at once, as Excel does (all but data tables for automatic except tables); so are held back data tables once
	// automatic.
	async setCalcMode(mode: SheetCalcMode, changes: SheetChangeSink, clock?: SliceClock): Promise<boolean> {
		const calc = this.workbook.calc

		if (mode === calc.mode) return false

		this.workbook.calc = { ...calc, mode }
		this.workbook.changes.workbookSection("calcPr")
		this.engine?.setManual(mode === "manual")
		changes.state?.()

		if (mode !== "manual" && calc.mode !== "auto") await this.calculateNow(undefined, changes, clock, mode === "auto")

		return true
	}

	// apply without manual calculation's holding back: every result stored.
	private applyNow(results: readonly RecalculatedCell[], log: CellLog | null, changes: SheetChangeSink): void {
		const storing = this.storingResults

		this.storingResults = true

		try {
			this.storeResults(results, log, changes)
		} finally {
			this.storingResults = storing
		}
	}

	// Results being stored (apply): the change log records them as calculated, not as an edit of their sheet.
	private storingResults = false

	// A result Calculate Now stored, recorded.
	private keepCalculated(sheet: SheetId, row: number, col: number, state: CellState): void {
		if (this.calculatedDropped || sheet >= this.sourceSheetEnd) return

		let cells = this.calculatedCells.get(sheet)

		if (cells === undefined) {
			cells = new Map()
			this.calculatedCells.set(sheet, cells)
		}

		cells.set(cellKeyOf(row, col), state)
	}

	// Whether a cell still holds a result Calculate Now stored: undoing every edit leaves it, though the inputs it was
	// calculated from may be back as they were.
	private keepsCalculated(): boolean {
		if (this.calculatedDropped) return true

		for (const [sheet, cells] of this.calculatedCells) {
			for (const [key, kept] of cells) {
				const now = this.state(sheet, Math.floor(key / SHEET_MAX_COLS), key % SHEET_MAX_COLS)

				if (
					now.present === kept.present &&
					now.kind === kept.kind &&
					now.value === kept.value &&
					now.formula === kept.formula &&
					(now.shown?.edited === true) === (kept.shown?.edited === true)
				)
					return true
			}
		}

		return false
	}

	private storeResults(results: readonly RecalculatedCell[], log: CellLog | null, changes: SheetChangeSink): void {
		// The values dynamic arrays spill, by sheet: written together (writeCells), as one write per cell rebuilds its
		// row block each time.
		const spilled = new Map<SheetId, { row: number; col: number; state: CellState }[]>()

		for (const result of results) {
			const sheet = this.engineSheets[result.sheet]
			const model = sheet === undefined ? null : this.model(sheet)

			if (sheet === undefined || model === null) continue

			const store = model.store as SheetStore

			if (result.spilled === true) {
				let writes = spilled.get(sheet)

				if (writes === undefined) spilled.set(sheet, (writes = []))

				this.spilledWrite(sheet, model, result, log, changes, writes)

				continue
			}

			const slot = store.locate(result.row, result.col)

			if (slot < 0 || store.formula(slot) < 0) continue

			// A dynamic array's cell: its range follows what it spills over, and its #SPILL! is its result.
			const spilling = result.spill !== undefined && this.spillsAt(store, slot, result.row, result.col)

			if (spilling && result.spill !== undefined) this.resizeSpill(sheet, store, slot, result.row, result.col, result.spill, log)

			// A held result is no longer what its formula gives, or an edit closed a circle through a cell holding a
			// result: kept, as reading the saved file here shows it, and Excel recalculates on load (logged, so an undo
			// takes that back). A held result of a cell showing nothing yet (its formula given again, which emptied it) is
			// written to it below.
			const empty = store.kind(slot) === CellKind.EMPTY
			const blank = empty && this.shownResults.get(sheet)?.get(cellKeyOf(result.row, result.col)) === undefined

			if ((result.stale === true && !blank) || (result.value === CYCLE && !empty)) {
				const state = this.state(sheet, result.row, result.col)

				if (state.shown?.edited === true) continue

				const stale: CellState = {
					...state,
					shown: { value: state.shown?.value ?? null, error: state.shown?.error ?? false, edited: true }
				}

				log?.touch(sheet, result.row, result.col, () => state, false)
				this.write(sheet, result.row, result.col, stale)

				if (this.recordingCalculated) this.keepCalculated(sheet, result.row, result.col, stale)

				continue
			}

			// What the cell already shows needs no writing (the engine reports a volatile call's dependents each time).
			if (this.showsResult(sheet, model, slot, result)) continue

			const kind = store.kind(slot)
			const unsupported =
				FormulaEngine.unsupported(result.value) && !(spilling && result.value === "#SPILL!") && !this.shownFailure(result)

			if (unsupported && result.value !== CYCLE && kind !== CellKind.EMPTY) continue

			log?.touch(sheet, result.row, result.col, () => this.state(sheet, result.row, result.col), false)

			const style = store.style(store.locate(result.row, result.col))
			const formula = store.formula(store.locate(result.row, result.col))
			const value = result.value === CYCLE ? 0 : result.value
			let next: CellState

			if (unsupported && result.value !== CYCLE) {
				next = {
					present: true,
					kind: CellKind.EMPTY,
					value: 0,
					style,
					formula,
					shown: { value, error: result.error === true, edited: true }
				}
			} else if (typeof value === "number") {
				next = { present: true, kind: CellKind.NUMBER, value, style, formula, shown: undefined }
			} else if (typeof value === "boolean") {
				next = { present: true, kind: CellKind.BOOLEAN, value: value ? 1 : 0, style, formula, shown: undefined }
			} else if (typeof value === "string") {
				next =
					result.error === true
						? {
								present: true,
								kind: CellKind.ERROR,
								value: model.store.strings.intern(value),
								style,
								formula,
								shown: undefined
							}
						: {
								present: true,
								kind: CellKind.FORMULA_STRING,
								value: model.store.strings.intern(encodeXstring(value)),
								style,
								formula,
								shown: undefined
							}
			} else {
				next = { present: true, kind: CellKind.EMPTY, value: 0, style, formula, shown: undefined }
			}

			// Excel calculates it as it loads the file.
			if (result.stale === true && next.shown === undefined) next = { ...next, shown: { value: null, error: false, edited: true } }

			this.write(sheet, result.row, result.col, next)
			changes.content(sheet, { startRow: result.row, startCol: result.col, endRow: result.row, endCol: result.col })

			if (this.recordingCalculated) this.keepCalculated(sheet, result.row, result.col, next)
		}

		for (const [sheet, writes] of spilled) {
			this.writeCells(sheet, writes)

			if (this.recordingCalculated) for (const write of writes) this.keepCalculated(sheet, write.row, write.col, write.state)
		}
	}

	// A #NAME? that comes from another cell's formula which shows it (holding no result of the file's in its place),
	// over a name the workbook does not define or a function Excel does not have: that formula's own error, which a
	// formula reading it gives too, as Excel does; not the engine failing (a name kept from it, a function it lacks).
	// Likewise the #SPILL! of a dynamic array with cells in its way.
	private shownFailure(result: RecalculatedCell): boolean {
		if ((result.value !== "#NAME?" && result.value !== "#SPILL!") || result.root === undefined) return false

		const sheet = this.engineSheets[result.root.sheet]
		const model = sheet === undefined ? null : this.model(sheet)

		if (model === null) return false

		const store = model.store as SheetStore
		const slot = store.locate(result.root.row, result.root.col)
		const formula = slot < 0 ? -1 : store.formula(slot)

		if (formula < 0) return false
		if (result.value === "#SPILL!") return this.spillsAt(store, slot, result.root.row, result.root.col)
		if (store.kind(slot) !== CellKind.EMPTY) return false

		// What Excel would not know either: the name the engine reports, else a function the formula calls.
		const unknown = result.unknown

		if (unknown !== undefined) return unknown.kind === "function" ? !this.excelCalls(unknown.name) : !this.definesName(unknown.name)

		return calledFunctions(store.formulas.formula(formula).text).some(name => !this.excelCalls(name))
	}

	// A function Excel calculates: one of its worksheet functions, an add-in's or macro's (_xludf.), or a LAMBDA the
	// workbook names.
	private excelCalls(name: string): boolean {
		return sheetFunction(name) !== undefined || /^_xludf\./iu.test(name) || this.definesName(name)
	}

	private definesName(name: string): boolean {
		const wanted = name.toUpperCase()

		return this.workbook.definedNames.some(defined => defined.name.toUpperCase() === wanted)
	}

	// Whether the cell's formula is a dynamic array of its own cell.
	spillsAt(store: SheetStore, slot: number, row: number, col: number): boolean {
		const id = store.formula(slot)

		if (id < 0 || store.formulas.kind(id) !== FormulaKind.ARRAY) return false

		const formula = store.formulas.formula(id)

		return (
			formula.ref !== null &&
			formula.ref.startRow === row &&
			formula.ref.startCol === col &&
			this.isDynamicArray(formula.cellMetadata)
		)
	}

	// A dynamic array's range made what it spills over now (logged): the formula written again with that ref.
	private resizeSpill(
		sheet: SheetId,
		store: SheetStore,
		slot: number,
		row: number,
		col: number,
		size: SpillSize,
		log: CellLog | null
	): void {
		const ref = store.formulas.ref(store.formula(slot))

		if (ref !== null && ref.endRow - ref.startRow + 1 === size.rows && ref.endCol - ref.startCol + 1 === size.cols) return

		const state = this.state(sheet, row, col)
		const resized = store.formulas.resize(store.formula(slot), {
			startRow: row,
			startCol: col,
			endRow: row + size.rows - 1,
			endCol: col + size.cols - 1
		})

		log?.touch(sheet, row, col, () => state, false)
		this.write(sheet, row, col, { ...state, formula: resized })

		// What it spills no longer waits for Calculate Now, where the edit is not its own.
		if (!this.calculatingNow) this.leaveArray(sheet, ref)
	}

	// A value a dynamic array spills into a cell of its own (or, null, takes back from it): a value, the cell's format
	// kept (logged), added to `writes`.
	private spilledWrite(
		sheet: SheetId,
		model: XlsxSheetModel,
		result: RecalculatedCell,
		log: CellLog | null,
		changes: SheetChangeSink,
		writes: { row: number; col: number; state: CellState }[]
	): void {
		const { row, col } = result
		const state = this.state(sheet, row, col)

		// A formula of the user's own is never written over (the engine reports none).
		if (state.present && state.formula >= 0) return

		log?.touch(sheet, row, col, () => state, false)

		if (this.holdsResults) {
			if (log?.isDirect(sheet, row, col) === true) log.spilled.add(log.indexOf(sheet, row, col))

			this.writtenOver.get(sheet)?.delete(cellKeyOf(row, col))
		}

		writes.push({ row, col, state: this.spilledState(model, result, state.present ? state.style : 0) })
		changes.content(sheet, { startRow: row, startCol: col, endRow: row, endCol: col })
	}

	// A cell holding a value a dynamic array spilled into it, in a format of its own.
	private spilledState(model: XlsxSheetModel, { value, error }: Pick<RecalculatedCell, "value" | "error">, style: number): CellState {
		if (value === null) return emptyState(style)
		if (typeof value === "number") return { present: true, kind: CellKind.NUMBER, value, style, formula: -1, shown: undefined }
		if (typeof value === "boolean")
			return { present: true, kind: CellKind.BOOLEAN, value: value ? 1 : 0, style, formula: -1, shown: undefined }
		if (error === true)
			return { present: true, kind: CellKind.ERROR, value: model.store.strings.intern(value), style, formula: -1, shown: undefined }

		const strings = this.workbook.sharedStrings
		const encoded = encodeXstring(value)
		const found = strings.find(encoded)
		const index = found >= 0 ? found : strings.append(encoded)

		if (found < 0) this.workbook.changes.sharedStringsAppended()

		return { present: true, kind: CellKind.SHARED_STRING, value: index, style, formula: -1, shown: undefined }
	}

	// --- Saving ---

	private hasEditedShown(): boolean {
		for (const results of this.shownResults.values()) for (const result of results.values()) if (result.edited === true) return true

		return false
	}

	async save(options: {
		readonly slicing?: Slicing
		readonly signal?: SheetAbortSignal
		readonly untouched?: boolean
	}): Promise<Exclude<SheetSaveResult, { ok: true }> | { ok: true; bytes: Uint8Array; changedParts: readonly string[] }> {
		if (this.closed) return { ok: false, reason: "closed", message: "The session is closed" }

		if (this.workbook.format === "ods") {
			const writer = this.writer

			if (writer === undefined) return { ok: false, reason: "gate", message: "An OpenDocument spreadsheet is not saved here" }

			const signal = options.signal
			// A close meanwhile ends the save at its next slice, as an abort does.
			const stop = { aborted: () => this.closed || signal?.aborted === true }
			const saved = await writer.save(this, {
				untouched: options.untouched === true,
				...(options.slicing !== undefined && { slicing: options.slicing }),
				signal: {
					get aborted(): boolean {
						return stop.aborted()
					}
				}
			})

			if (this.closed) return { ok: false, reason: "closed", message: "The session is closed" }
			if (options.signal?.aborted === true) return { ok: false, reason: "aborted", message: "The save was aborted" }

			return saved.ok
				? { ok: true, bytes: saved.bytes, changedParts: saved.changedParts }
				: { ok: false, reason: "gate", message: saved.message }
		}

		const encryption = this.encryption

		// Read before anything is awaited: a close meanwhile releases the key, which fails the seal rather than
		// handing out the zip.
		if (encryption?.sealer.released === true) return { ok: false, reason: "seal", message: "The workbook's key was released" }

		// Unedited: the sealed file as read (a copy, the source kept), not a fresh seal under a new salt.
		const sealed = encryption?.sealed

		if (options.untouched === true && sealed !== undefined) {
			const bytes = (await sealed.read(0, sealed.size)).slice()

			if (this.closed) return { ok: false, reason: "closed", message: "The session is closed" }

			return { ok: true, bytes, changedParts: [] }
		}

		// Asked for while an edited formula's result is still one this session could not calculate, or one manual
		// calculation has not calculated yet (an undo takes it back, so it is decided at each save). Every edit undone
		// (untouched), the cells hold the source's inputs and results: what the undos left held back calculates to
		// what they hold, unless a cell still holds a result Calculate Now stored, which no undo takes back.
		const changes = this.workbook.changes as ChangeLog
		const waiting = this.calcPending && (options.untouched !== true || this.keepsCalculated())

		changes.fullCalcOnLoad = this.hasEditedShown() || waiting

		const saved = await saveXlsx(
			{ opc: this.workbook.opc, workbook: this.workbook },
			options.slicing === undefined ? {} : { slicing: options.slicing }
		)

		if (!saved.ok) return { ok: false, reason: "gate", message: `${saved.reason}: ${saved.message}` }
		if (this.closed) return { ok: false, reason: "closed", message: "The session is closed" }
		if (options.signal?.aborted === true) return { ok: false, reason: "aborted", message: "The save was aborted" }

		const zip = saved.bytes

		if (zip === undefined) return { ok: false, reason: "gate", message: "The save wrote no bytes" }
		if (encryption === undefined) return { ok: true, bytes: zip, changedParts: saved.changedParts }

		try {
			const sealed = await encryption.sealer.seal(zip, {
				...(options.signal !== undefined && { signal: options.signal }),
				...(options.slicing !== undefined && { slicing: options.slicing })
			})

			if (!isSealedOfficeFile(sealed)) return { ok: false, reason: "seal", message: "The sealed save is not a compound file" }

			return { ok: true, bytes: sealed, changedParts: saved.changedParts }
		} catch (error) {
			return aborted(options.signal)
				? { ok: false, reason: "aborted", message: messageOf(error) }
				: { ok: false, reason: "seal", message: messageOf(error) }
		} finally {
			zip.fill(0)
		}
	}

	// The sheet as Excel's "CSV UTF-8" (at most MAX_CSV_BYTES): its data area, from A1 to the last row and column holding a value or a
	// formula, every row that wide, as LibreOffice's CSV export writes it, with a BOM. A cell holding only a format is
	// no data. Written row by row into one array of the output's exact size: memory is the output and the data cells,
	// never a row × column grid nor an array per field. A field holding a separator the next open weighs is quoted (writeCsv's stable).
	csv(sheet: SheetId): Uint8Array | SheetRefusal | null {
		const model = this.model(sheet)

		if (model === null) return null

		const store = model.store as SheetStore
		const rows: number[] = []
		const cols: number[] = []
		const fields: string[] = []
		let lastRow = -1
		let lastCol = -1
		let sorted = true
		let size = 0

		for (const block of store.blocks) {
			for (let i = 0; i < block.rowCount; i++) {
				const row = block.firstRow + (block.rows[i] ?? 0)

				for (let k = block.rowStarts[i] ?? 0; k < (block.rowStarts[i + 1] ?? 0); k++) {
					if (block.kinds[k] === CellKind.EMPTY && (block.formulas?.[k] ?? -1) < 0) continue

					const col = block.cols[k] ?? 0

					lastRow = Math.max(lastRow, row)
					lastCol = Math.max(lastCol, col)

					const text = this.cellView(sheet, row, col).text

					if (text === "") continue

					const last = rows.length - 1

					if (last >= 0 && (row < (rows[last] ?? 0) || (row === rows[last] && col <= (cols[last] ?? 0)))) sorted = false

					const field = csvField(text, ",", true)

					rows.push(row)
					cols.push(col)
					fields.push(field)
					size += utf8Length(field)

					if (size > MAX_CSV_BYTES) return CSV_TOO_LARGE
				}
			}
		}

		// The size is exact before anything is allocated: past the cap, refused.
		const total = 3 + (lastRow + 1) * (lastCol + 2) + size

		if (total > MAX_CSV_BYTES) return CSV_TOO_LARGE

		const order = Array.from(fields, (_, index) => index)

		if (!sorted) order.sort((a, z) => (rows[a] ?? 0) - (rows[z] ?? 0) || (cols[a] ?? 0) - (cols[z] ?? 0))

		// Each row ends with a line end, the last too: lastCol commas and CRLF a row, and the fields.
		const bytes = new Uint8Array(total)
		const encoder = new TextEncoder()
		let at = 3
		let next = 0

		bytes.set([0xef, 0xbb, 0xbf], 0)

		for (let row = 0; row <= lastRow; row++) {
			let col = 0

			for (; next < order.length && rows[order[next] ?? 0] === row; next++) {
				const index = order[next] ?? 0
				const target = cols[index] ?? 0

				bytes.fill(0x2c, at, at + target - col)
				at += target - col
				col = target
				at += encoder.encodeInto(fields[index] ?? "", bytes.subarray(at)).written
			}

			bytes.fill(0x2c, at, at + lastCol - col)
			at += lastCol - col
			bytes[at++] = 0x0d
			bytes[at++] = 0x0a
		}

		return bytes
	}

	cellDetail(cell: SheetCell): Omit<SheetCellDetail, "details"> {
		const view = this.cellView(cell.sheet, cell.row, cell.col)
		const model = this.model(cell.sheet)
		const array =
			model === null || (view.flags & (CellFlag.FORMULA | CellFlag.FORMULA_HIDDEN)) !== 0
				? null
				: legacyArrayAt(model, cell.row, cell.col)
		let input = view.input ?? view.text
		let flags = view.flags

		if (model !== null && array !== null) {
			flags |= CellFlag.FORMULA

			if (model.protection !== null && this.styles.formulaHidden(view.xf)) flags |= CellFlag.FORMULA_HIDDEN
			else input = this.arrayInput(model, array)
		}

		return {
			input,
			numFmt: this.styles.numFmtCode(view.xf),
			style: view.style,
			flags,
			locked: this.styles.locked(view.xf),
			formulaHidden: this.styles.formulaHidden(view.xf),
			fill: this.styles.fill(view.xf)
		}
	}

	// A copy the session made, its latest from now on.
	holdCopy(clip: XlsxClip): void {
		this.placeCopy(clip)
		this.writer?.copied?.(this, clip)
	}

	// A cut block's paste (`move` names it), made, undone or redone, took the cells of `range` elsewhere.
	cellsLeft(sheet: SheetId, range: SheetRange, move: object): void {
		this.clipSource?.leave(this.clip?.sheet === sheet ? range : null, move)
	}

	// The held copy, its cells where it says they are.
	placeCopy(clip: XlsxClip): void {
		this.clip = clip
		this.clipSource = new ClipSource(clip.grid.range)
	}

	// How far the held copy's cells (or its columns, for their widths) moved since they were copied; null when an edit cut
	// through them.
	copyMoved(columns: boolean): { readonly rows: number; readonly cols: number } | null {
		return (columns ? this.clipSource?.columns() : this.clipSource?.cells()) ?? null
	}

	// Results stored from now on may follow from the edit; and whether the format's writer can hold what it does (an
	// OpenDocument spreadsheet's).
	beginEdit(command: SheetCommand): void {
		this.moment = ++this.edits
		this.workbook.changes.editBegun()
		this.writer?.begin?.(this, command)
		this.sharedAtEdit = this.workbook.sharedStrings.appendedBytes
		this.stringsAtEdit.clear()

		for (const entry of this.workbook.sheets) {
			const model = this.model(entry.id)

			if (model !== null) this.stringsAtEdit.set(entry.id, model.store.strings.estimateBytes())
		}
	}

	resizing(command: SheetCommand, grouped: boolean): Promise<SizedStep | null> {
		return this.keptSizes.before(command, grouped)
	}

	placeObjects(command: SheetCommand | null, changes: SheetChangeSink): SheetEditStep | null {
		return this.keptSizes.place(command, changes)
	}

	// What the edit added to the string tables, which never give an entry back, an undo included. A sheet the edit
	// itself loaded is left out: its own strings came with its parse.
	editRetainedBytes(): number {
		let bytes = this.workbook.sharedStrings.appendedBytes - this.sharedAtEdit

		for (const [sheet, before] of this.stringsAtEdit) bytes += (this.model(sheet)?.store.strings.estimateBytes() ?? before) - before

		return Math.max(0, bytes)
	}

	heldBytes(): SheetHeldBytes {
		let left = 0
		let made = 0
		let back = 0
		let copied = 0

		for (const entry of this.workbook.sheets) {
			const held = this.store(entry.id)?.takeHeld() ?? NOTHING_HELD

			left += held.left
			made += held.made
			back += held.back
			copied += held.copied
		}

		return { left, made, back, copied: copied + this.keptSizes.takeWritten() }
	}

	// The string tables' bytes as the current edit began: the shared table's appended entries, each loaded sheet's own.
	private sharedAtEdit = 0
	private readonly stringsAtEdit = new Map<SheetId, number>()

	revisit(rollback: boolean): void {
		this.moment = 0
		this.keptSizes.forget(rollback)
	}

	editUndone(): void {
		this.writer?.refused?.(this)
	}

	checkEdit(touched: ReadonlyMap<SheetId, readonly SheetRange[]>, command: SheetCommand): SheetRefusal | null {
		return this.writer?.check?.(this, touched, command) ?? null
	}

	// What only edits and saving need goes: the engine.
	viewOnly(): void {
		this.dropEngine()
	}

	close(): void {
		this.closed = true
		this.dropEngine()
		this.encryption?.release()
	}
}

// A sheet's rectangle of cells.
interface ReadArea {
	readonly sheet: SheetId
	readonly startRow: number
	readonly endRow: number
	readonly startCol: number
	readonly endCol: number
}

// A legacy array formula's text (the file's syntax) made to give exactly its block of `size`: Excel fills the block
// from the array the formula gives, a single row or column (or one value) repeated over it and #N/A where the
// block runs past the array's end (support.microsoft.com "Guidelines and examples of array formulas"). The array
// is calculated once and spills over the block as a dynamic array does, the block's other cells holding its values.
function legacyBlockFormula(text: string, size: SpillSize): string {
	const a = "_xlpm.a"
	const r = "_xlpm.r"
	const c = "_xlpm.c"
	const i = "_xlpm.i"
	const j = "_xlpm.j"
	const outside = `OR(AND(${r}>1,${i}>${r}),AND(${c}>1,${j}>${c}))`
	const value = `INDEX(${a},IF(${r}=1,1,${i}),IF(${c}=1,1,${j}))`

	return `_xlfn.LET(${a},${text},${r},ROWS(${a}),${c},COLUMNS(${a}),_xlfn.MAKEARRAY(${size.rows},${size.cols},_xlfn.LAMBDA(${i},${j},IF(${outside},NA(),${value}))))`
}

// A data table as the engine calculates it (the engine's TABLE_FUNCTION): the formula giving its results (null where an
// input cell is deleted, del1 and del2, or none), and what it reads. ECMA-376 Part 1 §18.3.1.40: the ref is the
// table's results; dt2D a two-variable table, whose formula sits at the corner above and left of them, r1 its row
// input cell (taking the values of the row above) and r2 its column input cell (the column to the left); otherwise dtr
// a table of values across the row above with a formula per row in the column to the left, else values down the
// column to the left with a formula per column in the row above, r1 the input cell. Null where the values or formulas
// would sit off the sheet.
function dataTableLayout(formula: XlsxFormula): { readonly formula: string | null; reads(sheet: SheetId): ReadArea[] } | null {
	const ref = formula.ref

	if (ref === null || ref.startRow < 1 || ref.startCol < 1) return null

	const twoD = (formula.flags & FormulaFlag.TWO_D) !== 0
	const across = (formula.flags & FormulaFlag.ROW_INPUT) !== 0
	const input = (text: string | undefined, deleted: number): Box | null => {
		const at = text === undefined || (formula.flags & deleted) !== 0 ? undefined : parseCellRef(text)

		return at === undefined ? null : { startRow: at.row, endRow: at.row, startCol: at.col, endCol: at.col }
	}
	const first = input(formula.r1, FormulaFlag.DELETED_1)
	const second = twoD ? input(formula.r2, FormulaFlag.DELETED_2) : null
	const above: Box = { startRow: ref.startRow - 1, endRow: ref.startRow - 1, startCol: ref.startCol, endCol: ref.endCol }
	const left: Box = { startRow: ref.startRow, endRow: ref.endRow, startCol: ref.startCol - 1, endCol: ref.startCol - 1 }
	const corner: Box = { startRow: ref.startRow - 1, endRow: ref.startRow - 1, startCol: ref.startCol - 1, endCol: ref.startCol - 1 }
	// The engine's arguments in order: formulas, input, values (and the second input and its values).
	const areas = twoD ? [corner, first, above, second, left] : across ? [left, first, above] : [above, first, left]
	const given = areas.filter(area => area !== null)
	const text =
		given.length < areas.length
			? null
			: given.map(area => {
					const start = dollarCell(area.startRow, area.startCol)

					return area.startRow === area.endRow && area.startCol === area.endCol
						? start
						: `${start}:${dollarCell(area.endRow, area.endCol)}`
				})

	return {
		formula: text === null ? null : `=${SPILL_FUNCTION}(${TABLE_FUNCTION}(${String(twoD ? 2 : across ? 1 : 0)},${text.join(",")}))`,
		reads: sheet => given.map(area => ({ sheet, ...area }))
	}
}

// A block of a sheet's cells, inclusive.
interface Box {
	readonly startRow: number
	readonly endRow: number
	readonly startCol: number
	readonly endCol: number
}

// $A$1 for a cell.
function dollarCell(row: number, col: number): string {
	return `$${columnName(col)}$${String(row + 1)}`
}

// Each of `cells` of `sheet` as an area of its own.
function cellAreas(sheet: SheetId, cells: readonly { row: number; col: number }[]): ReadArea[] {
	return cells.map(cell => ({ sheet, startRow: cell.row, endRow: cell.row, startCol: cell.col, endCol: cell.col }))
}

function overlaps(a: ReadArea, b: ReadArea): boolean {
	return a.startRow <= b.endRow && b.startRow <= a.endRow && a.startCol <= b.endCol && b.startCol <= a.endCol
}

// The box around cells (cellKeyOf), null for none.
function boxOfKeys(keys: ReadonlySet<number>): { startRow: number; startCol: number; endRow: number; endCol: number } | null {
	if (keys.size === 0) return null

	const box = { startRow: SHEET_MAX_ROWS, startCol: SHEET_MAX_COLS, endRow: -1, endCol: -1 }

	for (const key of keys) {
		const row = Math.floor(key / SHEET_MAX_COLS)
		const col = key % SHEET_MAX_COLS

		box.startRow = Math.min(box.startRow, row)
		box.endRow = Math.max(box.endRow, row)
		box.startCol = Math.min(box.startCol, col)
		box.endCol = Math.max(box.endCol, col)
	}

	return box
}

// Whether a reference names the same cells wherever it is read ($A$1, $A:$A, $1:$1).
function absoluteArea(area: RefArea): boolean {
	if (area.kind === "cols") return area.startColAbs && area.endColAbs
	if (area.kind === "rows") return area.startRowAbs && area.endRowAbs

	return area.startRowAbs && area.startColAbs && (!area.range || (area.endRowAbs && area.endColAbs))
}

// An inclusive span of columns (rows) whose cells alone an edit of rows (columns) moves.
interface CellBand {
	readonly start: number
	readonly end: number
}

// A cell's key after rows or columns move, or -1 when they deleted it.
function shiftedKey(key: number, edit: AxisEdit & { readonly band?: CellBand }): number {
	const row = Math.floor(key / SHEET_MAX_COLS)
	const col = key % SHEET_MAX_COLS
	const index = edit.axis === "rows" ? row : col
	const cross = edit.axis === "rows" ? col : row

	if (index < edit.at || (edit.band !== undefined && (cross < edit.band.start || cross > edit.band.end))) return key
	if (edit.type === "delete" && index < edit.at + edit.count) return -1

	const next = edit.type === "insert" ? index + edit.count : index - edit.count

	return edit.axis === "rows" ? cellKeyOf(next, col) : cellKeyOf(row, next)
}

function rangeKey({ startRow, startCol, endRow, endCol }: SheetRange): string {
	return `${String(cellKeyOf(startRow, startCol))}:${String(cellKeyOf(endRow, endCol))}`
}

function holdsKey({ startRow, startCol, endRow, endCol }: SheetRange, key: number): boolean {
	const row = Math.floor(key / SHEET_MAX_COLS)
	const col = key % SHEET_MAX_COLS

	return row >= startRow && row <= endRow && col >= startCol && col <= endCol
}

function holdsContent({ kind, formula }: CellState): boolean {
	return kind !== CellKind.EMPTY || formula >= 0
}

// Whether two states of a cell differ in nothing but the format (and the result shown of a formula the file keeps none
// for).
function sameContent(a: CellState, b: CellState): boolean {
	return a.kind === b.kind && a.value === b.value && a.formula === b.formula
}

// A defined name's key among XlsxDocument's positional names: its sheet (none for a workbook name) and upper-case name.
function positionalKey(sheet: SheetId | null, upper: string): string {
	return `${sheet === null ? "" : String(sheet)}\u0000${upper}`
}

// Two lists of runs, each ascending and apart from the other, as one ascending list.
function mergeRuns(a: readonly AxisRun[], b: readonly AxisRun[]): readonly AxisRun[] {
	if (a.length === 0) return b
	if (b.length === 0) return a

	const merged: AxisRun[] = []
	let i = 0
	let j = 0

	while (i < a.length || j < b.length) {
		const left = a[i]
		const right = b[j]

		if (left !== undefined && (right === undefined || left.first < right.first)) {
			merged.push(left)
			i++
		} else if (right !== undefined) {
			merged.push(right)
			j++
		}
	}

	return merged
}

function axisLayout(defaultSize: number, indices: number[], sizes: number[], styles: number[], flags: number[]): SheetAxisLayout {
	return {
		defaultSize,
		indices: Uint32Array.from(indices),
		sizes: Float32Array.from(sizes),
		styles: Uint32Array.from(styles),
		flags: Uint16Array.from(flags)
	}
}

// A split window as the grid shows it: the top-left pane from the view's first cell, the bottom-right from the pane's.
function layoutSplit(view: XlsxSheetView, split: NonNullable<XlsxSheetView["split"]>): SheetSplit {
	const firstRow = Math.min(view.topRow, SHEET_MAX_ROWS - 1)
	const firstCol = Math.min(view.leftCol, SHEET_MAX_COLS - 1)

	return {
		x: split.x,
		y: split.y,
		firstRow,
		firstCol,
		topRow: split.y > 0 ? Math.min(split.topLeftRow, SHEET_MAX_ROWS - 1) : firstRow,
		leftCol: split.x > 0 ? Math.min(split.topLeftCol, SHEET_MAX_COLS - 1) : firstCol
	}
}

// A frozen view as the grid shows it (ECMA-376 Part 1 §18.3.1.66, §18.3.1.87): the frozen block starts at the view's
// first row (column) and the scrolling pane past it, at the pane's first cell; an axis with nothing frozen starts
// where the view does (a pane's first cell names the scrolling pane, which that axis does not split: [MS-XLS] Pane
// rwTop and colLeft name the bottom and right panes).
function layoutPane(view: XlsxSheetView, frozen: NonNullable<XlsxSheetView["frozen"]>): SheetPane {
	const firstRow = frozen.rows > 0 ? Math.min(view.topRow, SHEET_MAX_ROWS - 1 - frozen.rows) : 0
	const firstCol = frozen.cols > 0 ? Math.min(view.leftCol, SHEET_MAX_COLS - 1 - frozen.cols) : 0

	return {
		rows: frozen.rows,
		cols: frozen.cols,
		firstRow,
		firstCol,
		topRow: frozen.rows > 0 ? Math.min(Math.max(frozen.topLeftRow, firstRow + frozen.rows), SHEET_MAX_ROWS - 1) : view.topRow,
		leftCol: frozen.cols > 0 ? Math.min(Math.max(frozen.topLeftCol, firstCol + frozen.cols), SHEET_MAX_COLS - 1) : view.leftCol
	}
}
