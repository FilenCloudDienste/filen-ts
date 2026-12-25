import { appendAll, spliceAll } from "../../arrays"
import { ISO_1900, type DateBase } from "../numfmt/date"
import {
	CellError,
	DenseSparseChooseBasedOnThreshold,
	EmptyValue,
	DetailedCellError,
	ErrorType,
	FunctionArgumentType,
	FunctionPlugin,
	HyperFormula,
	type ConfigParams,
	type ImplementedFunctions,
	type RawCellContent,
	type SimpleCellAddress,
	SimpleRangeValue
} from "hyperformula"
import type { AxisEdit } from "../model/edits"
import type { SheetLocale } from "../protocol"
import { drain, runSliced, type SliceClock } from "../../slicing"
import { GOAL_SEEK_FUNCTION } from "../functions/engineNames"
import { cellName } from "../refs/cellRef"
import {
	deadReferences,
	formulaInputs,
	holdsFixedOffset,
	quoteSheetNames,
	renameSheetInFormula,
	repositionedOffsets,
	sameSheet,
	sheetNameNeedsQuotes,
	shiftFormula,
	spannedReferences
} from "../refs/formulaRefs"
import { cellKey, cellKeyCol, cellKeyRow, MAX_COLUMNS, MAX_ROWS } from "../model/model"
import type { SizeAxis } from "../sizes/sizes"
import { registerSheetFunctions } from "./functions"
import type { NameVertex } from "./functions/lambda"
import { installIndirect, readsInto, withIndirect, type IndirectHost, type IndirectRead, type SheetReader } from "./functions/indirect"
import type { CellFacts } from "./functions/info"
import { CALLS_PIVOT, withPivots, type PivotLookup, type PivotSnapshot } from "./functions/pivotData"
import { crossingFormulas } from "./functions/reference"
import { severalCells } from "./functions/severalCells"
import { Draws, installHeldDates, withDraws } from "./functions/draws"
import { withExternalAreas } from "./functions/external"
import type { ExternalAreas } from "./externalValues"
import { sameError, sameValue, spillError, withSpill, type SpillHost, type SpilledValues, type SpillSize } from "./functions/spill"
import { errorText } from "./functions/text2"
import {
	ERROR_TEXT as EXCEL_ERROR_TEXT,
	GENERIC_ERRORS,
	genericErrorText,
	guardFunctionPlugins,
	installLiftTracking,
	MAX_RANGE_CELLS,
	trackLifts,
	UNMODELED,
	unwrap,
	withRowState,
	type PluginAst,
	type PluginRange,
	type PluginScalar
} from "./functions/plugin"
import { textDateParser } from "./textDates"
import { installErrorValues } from "./errorValues"
import { installExactSearch } from "./exactSearch"
import { installSharedRanges } from "./sharedRanges"
import { installSparseRanges } from "./sparseRanges"
import { blockRead, installWholeRanges, wholeReadCells, WholeRanges, withWholeRanges, type Extent } from "./wholeRanges"
import { installCircles, withCircles, type CircleHost, type Iteration } from "./iteration"
import { installCompactGraph } from "./compactGraph"
import { forgetLast, installProvidedCells, materialize, providedSheet } from "./providedCells"
import { buildSteps, type BuildSheet } from "./slicedBuild"
import { displayedScalar, installDisplayedPrecision, withDisplayedPrecision, type DisplayedNumber } from "./displayedPrecision"

// HyperFormula over a workbook, for recalculating what an edit changes. Built only once the workbook has a
// formula to care about, and kept in step with the workbook from then on (cells, inserted and deleted rows
// and columns, added and renamed sheets). Formula text is never read back from it: references are moved in
// the workbook's own text (refs/formulaRefs.ts), which stays Excel's.
// GPL-3.0 licensed, as the app (AGPL-3.0) may combine it.
const LICENSE_KEY = "gpl-v3"

// A cell or a range a formula reads (Trace Precedents), by grid sheet index.
export interface EngineTraceArea {
	readonly sheet: number
	readonly startRow: number
	readonly startCol: number
	readonly endRow: number
	readonly endCol: number
}

export interface RecalculatedCell {
	sheet: number
	row: number
	col: number
	// A number, string, boolean, error text ("#DIV/0!") or null. Dates come as serial numbers.
	value: number | string | boolean | null
	// The value is an error, not text that reads like one.
	error?: true
	// A result held from the file (HeldResult) whose inputs changed: it is no longer what the formula gives. The
	// value is the held one.
	stale?: true
	// A dynamic-array formula's cell: what it spills over now from its own cell (1 by 1 when it is #SPILL!).
	spill?: SpillSize
	// A cell a dynamic-array formula spills over, not a formula of its own: its value now (null where the spill no
	// longer reaches).
	spilled?: true
	// An error that comes from another cell's formula (propagated): that cell, by sheet index.
	root?: { readonly sheet: number; readonly row: number; readonly col: number }
	// What a #NAME? did not know: a function or a name, as written.
	unknown?: { readonly kind: "function" | "name"; readonly name: string }
}

// A value FormulaEngine.calculate gives: an error by its text ("#N/A").
export type CalculatedValue = RecalculatedCell["value"] | { readonly error: string }

// What FormulaEngine.calculate gives, row-major.
export interface CalculatedValues {
	readonly rows: number
	readonly cols: number
	readonly values: readonly CalculatedValue[]
}

// The engine's words for what a #NAME? did not know (HyperFormula's ErrorMessage.FunctionName and
// NamedExpressionName).
const UNKNOWN_FUNCTION = /^Function name (.+) not recognized\.$/u
const UNKNOWN_NAME = /^Named expression (.+) not recognized\.$/u

// A formula's stored result, held by the engine in its place: the formula is not calculated here (a function the
// engine lacks, an array formula, syntax it cannot read). It depends on no cell there: the caller knows what the
// formula reads and tells when that changes; the engine reports it stale at each inserted or deleted row or column.
export class HeldResult {
	readonly value: RawCellContent

	constructor(value: RawCellContent) {
		this.value = value
	}
}

export interface CellAt {
	readonly row: number
	readonly col: number
}

// A cell to give the engine. A formula also carries the result the file stored, when it has one: should
// the engine not read the formula (syntax it lacks) or not know a function in it, the cell holds that
// result instead, so what depends on it still calculates.
export interface EngineCell {
	row: number
	col: number
	content: RawCellContent | HeldResult
	fallback?: RawCellContent
	// A dynamic-array formula (calculated through SPILL_FUNCTION, or held): what it spills over now.
	spill?: SpillSize
	// Whether it is a dynamic array or a legacy one over a block of that size is not known: measured when it first
	// calculates (FormulaEngine.fillsRange), spilling nothing of another size meanwhile.
	unsettled?: true
	// Put back by an undo or redo, or moved, the cells `spill` covers with it: what they hold is what it spilled there,
	// whatever an array in this cell before spilled.
	restored?: true
	// With `restored`: the array spilled over more than its own cell before the edit emptied its results. It takes cells
	// again before an array that spilled nothing (Spill.emptied).
	emptied?: true
	// The cells `spill` covers that hold values of their own, not what it spilled there.
	own?: readonly CellAt[]
	// It fills exactly the cells `spill` covers (a legacy array block, a data table): no dynamic array takes one of them,
	// the one it meets shows #SPILL!.
	fixed?: true
}

export interface EngineSheet {
	name: string
	// A held cell (HeldResult) is listed in `formulas` too.
	rows: (RawCellContent | HeldResult)[][]
	// Its formula cells that carry a fallback or hold a result, or spill (EngineCell.spill).
	formulas: EngineCell[]
	// Its value cells given apart from `rows` (which then holds its formula cells), in row-major order, yielding
	// between parts; read again where the engine is built again.
	values?: BuildSheet["values"]
	// One past its last row and column holding a cell, where `rows` holds formulas alone.
	extent?: { readonly height: number; readonly width: number }
}

// A block of cells a dynamic array would spill over, 0-based and inclusive.
export interface SpillRange {
	readonly startRow: number
	readonly startCol: number
	readonly endRow: number
	readonly endCol: number
}

export interface EngineName {
	name: string
	expression: string
	// Grid sheet index of a sheet-scoped name.
	scope?: number
}

// What functions read of a workbook besides values: a cell's facts by grid sheet index and the workbook's file name (""
// without one), for CELL and INFO (functions/info.ts), and for INDIRECT the cells a table or structured reference names,
// as a reference read on the sheet of the formula's cell (row and column -1: in no cell); undefined for no such table,
// null where it cannot be told now.
export interface EngineInfo {
	cell(sheet: number, row: number, col: number): CellFacts | null
	fileName(): string
	table?(text: string, sheet: number, row: number, col: number): string | null | undefined
}

// A circular reference the engine's functions find (INDIRECT reading its own cell). Excel, not iterating, shows 0 for
// it; iterating, the result it stored. Circles in what formulas name are calculated as Excel does (iteration.ts).
export const CYCLE = "#CYCLE!"

// The workbook's iterative calculation (calcPr iterate): circles are iterated. `recalculateOnLoad`: the build
// iterates them too, where Excel recalculates on open (calcPr fullCalcOnLoad); otherwise they keep the file's results.
export interface EngineIteration extends Iteration {
	readonly recalculateOnLoad?: boolean
}

// A formula cell on a circular reference, by grid sheet index.
export interface CircularCell {
	readonly sheet: number
	readonly row: number
	readonly col: number
}

// Excel's own bound on Maximum Iterations.
const MAX_ITERATIONS = 32_767

// Excel's own error texts, which the files store and the grid shows, and the engine's circle's.
const ERROR_TEXT: Readonly<Partial<Record<ErrorType, string>>> = { ...EXCEL_ERROR_TEXT, [ErrorType.CYCLE]: CYCLE }

const INSERT_RUN = 10_000

// The deletions kept for their undo (cutNames): the oldest dropped past it.
const MAX_CUT_RECORDS = 256

// A formula calling SUBTOTAL or AGGREGATE, which read whether rows are hidden.
const CALLS_TOTAL = /(?:SUBTOTAL|AGGREGATE)\s*\(/i
// Either: the cells calculated again when rows are hidden or shown, or pivot tables change.
const CALLS_NOTED = /(?:SUBTOTAL|AGGREGATE|GETPIVOTDATA)\s*\(/i

// The most cells the engine may copy for one removal: it copies what it removes for an undo of its own (every cell
// of the removed rows across the sheet's width, of a removed sheet), which far cells make billions.
const MAX_COPIED_CELLS = 1_048_576

// An operation the engine cannot do within bounds: the caller refuses the edit, or drops the engine and builds it
// again from the cells when next needed.
export class EngineLimitError extends Error {
	constructor() {
		super("spreadsheet: the formula engine would copy too many cells")
	}
}

// An undo the engine holds no record of what it takes back for: the caller drops the engine and builds it again.
export class EngineStaleError extends Error {
	constructor() {
		super("spreadsheet: the formula engine holds no record of the edit an undo takes back")
	}
}

// The rounds of INDIRECT calculated again for what they read (followingRounds): past them a chain of INDIRECT reading
// INDIRECT keeps what it has. A chain of dynamic arrays goes on a round for each array, as each waits for the round
// that writes the one it reads.
const INDIRECT_ROUNDS = 16
// The most rounds whatever the arrays: each may calculate all of them again.
const MAX_ROUNDS = 1_024

// Changed cells times INDIRECT reads past which every INDIRECT is calculated again rather than each matched.
const INDIRECT_MATCHES = 4_000_000

// A cell a dynamic-array formula deleted with its own cell had spilled over (engine sheet id), and the value it spilled
// there.
interface Orphan {
	readonly address: SimpleCellAddress
	readonly value: PluginScalar
}

// A formula as the engine's parser reads it.
interface ParsedFormula {
	readonly ast: PluginAst
	readonly dependencies: unknown
}

// A dynamic-array formula: what it spills over now from its cell, the values it spilled there (the file's before it
// first calculated here), and what its latest calculation gave, until written (writeSpills).
interface Spill {
	readonly address: SimpleCellAddress
	size: SpillSize
	values: SpilledValues
	// removed: the formula is gone from its cell, and what it spilled is cleared.
	next: { readonly values: readonly (readonly PluginScalar[])[]; readonly blocked: boolean; readonly removed?: true } | undefined
	// Not known to be a dynamic array (EngineCell.unsettled): the size its formula gave (null: not calculated).
	unsettled?: { size: SpillSize | null } | undefined
	// Its results were emptied by the edit it is given again for (EngineCell.emptied), until it calculates.
	emptied?: true | undefined
	// The formula as it was given.
	formula?: string
	// It fills a range of its own (EngineCell.fixed).
	fixed?: true | undefined
	// Of the cells it was given over, those holding values of their own (EngineCell.own), until its values are read
	// (snapshotSpills).
	own?: readonly CellAt[] | undefined
}

// Which of the arrays calculated together (`pending`) wait, their cells wanted by another: of two in each other's way
// one alone spills, as in Excel. One that fills a range of its own (Spill.fixed) goes first, then one that wants no more
// than it spills over already, then one that spills over cells, then one whose results were emptied to be spilled again;
// among equals the topmost, then the leftmost, whatever the order they calculated in. Each that waits is given with the
// cells of those before it that it meets.
function spillConflicts(pending: readonly Spill[]): Map<Spill, SpillRange[]> {
	const waiting = new Map<Spill, SpillRange[]>()
	const wanted: { readonly entry: Spill; readonly sheet: number; readonly range: SpillRange }[] = []

	for (const entry of pending) {
		const { address, next } = entry
		const rows = next?.values.length ?? 0
		const cols = next?.values[0]?.length ?? 0

		if (next === undefined || next.blocked || rows * cols <= 1) continue

		wanted.push({
			entry,
			sheet: address.sheet,
			range: { startRow: address.row, startCol: address.col, endRow: address.row + rows - 1, endCol: address.col + cols - 1 }
		})
	}

	if (wanted.length < 2) return waiting

	wanted.sort((a, b) => a.sheet - b.sheet || a.range.startRow - b.range.startRow || a.range.startCol - b.range.startCol)

	// Those meeting another, found from the top down: mostly none.
	const contested = new Set<(typeof wanted)[number]>()
	let open: typeof wanted = []

	for (const next of wanted) {
		open = open.filter(other => other.sheet === next.sheet && other.range.endRow >= next.range.startRow)

		for (const other of open)
			if (other.range.startCol <= next.range.endCol && other.range.endCol >= next.range.startCol) contested.add(other).add(next)

		open.push(next)
	}

	const rank = ({ entry: { size, emptied, fixed }, range }: (typeof wanted)[number]): number => {
		if (fixed === true) return 0
		if (size.rows * size.cols <= 1) return emptied === true ? 3 : 4

		return range.endRow - range.startRow < size.rows && range.endCol - range.startCol < size.cols ? 1 : 2
	}
	const taken: typeof wanted = []

	// The sort is stable: those of one rank stay from the top down.
	for (const next of wanted.filter(entry => contested.has(entry)).sort((a, b) => rank(a) - rank(b))) {
		const met = taken.filter(
			({ sheet, range }) =>
				sheet === next.sheet &&
				range.startRow <= next.range.endRow &&
				range.endRow >= next.range.startRow &&
				range.startCol <= next.range.endCol &&
				range.endCol >= next.range.startCol
		)

		if (met.length === 0) taken.push(next)
		else
			waiting.set(
				next.entry,
				met.map(({ range }) => range)
			)
	}

	return waiting
}

// Whether one of the arrays calculated (`pending`) spills over a cell now, by the values each is about to write. Looked
// up by column, prepared when first asked: most passes clear nothing.
function spillCover(pending: readonly Spill[]): (at: SimpleCellAddress) => boolean {
	const areas = pending.flatMap(({ address, next }) =>
		next === undefined || next.blocked
			? []
			: [{ ...address, endRow: address.row + next.values.length - 1, endCol: address.col + (next.values[0]?.length ?? 1) - 1 }]
	)
	let columns: Map<string, { readonly row: number; readonly endRow: number }[]> | undefined

	return ({ sheet, row, col }) => {
		if (columns === undefined) {
			columns = new Map()

			for (const area of areas)
				for (let at = area.col; at <= area.endCol; at++) {
					const key = `${String(area.sheet)}:${String(at)}`
					const held = columns.get(key)

					if (held === undefined) columns.set(key, [area])
					else held.push(area)
				}
		}

		return columns.get(`${String(sheet)}:${String(col)}`)?.some(area => row >= area.row && row <= area.endRow) === true
	}
}

function sameKeys(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	if (a.size !== b.size) return false

	for (const key of a) if (!b.has(key)) return false

	return true
}

// Whether the value a cell holds is the one spilled there.
function spilledValue(spilled: PluginScalar, held: PluginScalar): boolean {
	if (spilled === held) return true

	const a = typeof spilled === "object" && spilled !== null && "val" in spilled ? spilled.val : spilled
	const b = typeof held === "object" && held !== null && "val" in held ? held.val : held

	if (a instanceof CellError && b instanceof CellError) return sameError(a, b)

	return a === b
}

// A spilled value as content the engine takes: text stays text, an error its text.
function spilledContent(value: PluginScalar): RawCellContent {
	if (value instanceof CellError) return errorText(value)
	if (value === EmptyValue) return 0
	if (typeof value === "string") return `'${value}`
	if (typeof value === "object" && value !== null && "val" in value) return value.val

	return value
}

// Failing formulas at build past which the engine is built again with them held.
const REBUILD_FAILING = 256

// What the engine gives back for a formula it could not read at all.
const PARSE_ERROR = "#ERROR!"

// Content standing in for a formula the engine cannot be given: text reading as its parse error.
export const UNPARSEABLE = `'${PARSE_ERROR}`

// Changed cells read back between yields to a slice clock (releaseEvaluation).
const READ_PART = 4_096

// Cells a dynamic array spills written and evaluated between yields to a slice clock: a few milliseconds of work.
const SPILL_PART = 4_096

// A recalculated cell's key in a batch's changes.
function changeKey(address: SimpleCellAddress): string {
	return `${String(address.sheet)},${String(address.row)},${String(address.col)}`
}

function exported(value: unknown): RecalculatedCell["value"] {
	if (value instanceof DetailedCellError) {
		// #CALC!, #NULL! and the others the engine has no type for: its generic error with that message
		// (functions/plugin.ts GENERIC_ERRORS).
		return genericErrorText(value) ?? ERROR_TEXT[value.type] ?? value.value
	}

	return typeof value === "number" || typeof value === "string" || typeof value === "boolean" ? value : null
}

// Excel's smallest positive number ("Excel specifications and limits"): a result below it is 0.
const SMALLEST = 2.2250738585072014e-308
const NUM_ERROR = new DetailedCellError(new CellError(ErrorType.NUM), "#NUM!")

// A number result at Excel's 15 significant digits ("Excel specifications and limits"), from the value the engine
// holds: its export scales by a power of ten, which overflows past about 1e294 and below about 1e-294 (Infinity or
// NaN) and is off in the last digit for large numbers (1e300 as 9.999999999999999e299). Past a double, #NUM!.
function heldNumber(held: unknown): number | DetailedCellError {
	const value = typeof held === "object" && held !== null && "val" in held ? held.val : held

	return typeof value === "number" && Number.isFinite(value) ? heldDigits(value) : NUM_ERROR
}

function heldDigits(value: number): number {
	if (Math.abs(value) < SMALLEST) return 0

	const rounded = Number(value.toPrecision(15))

	return Number.isFinite(rounded) ? rounded : value
}

// Whether two results are shown as the same value.
function sameResult(a: unknown, b: unknown): boolean {
	const [one, other] = [a, b].map(value => (typeof value === "number" ? heldNumber(value) : value))

	return exported(one) === exported(other) && one instanceof DetailedCellError === other instanceof DetailedCellError
}

// Runs work with the random numbers and the time standing still, for results of formulas reading them to compare.
function steadily<T>(work: () => T): T {
	const { random } = Math
	const { now } = Date
	const time = now()

	Math.random = () => 0.5
	Date.now = () => time

	try {
		return work()
	} finally {
		Math.random = random
		Date.now = now
	}
}

interface Pending {
	address: SimpleCellAddress
	content: RawCellContent | HeldResult
	fallback: RawCellContent | undefined
}

// What the held-result functions answer from: the engine running now (calls into HyperFormula are synchronous).
// A defined name a deletion cut: as it was before the deletion, and the text the deletion left (shiftNames).
type CutName = { readonly before: EngineName; readonly after: string }

type CutNames = { readonly sheet: number; readonly edit: AxisEdit; readonly names: Map<string, CutName> }

type HeldAnswer = (id: number, address: SimpleCellAddress) => number | string | boolean | CellError

let running: HeldAnswer | null = null

const HELD = "FILEN.HELD"
// The formula kept beside a held result.
const HELD_FORMULA = /^=FILEN\.HELD\(\d+,(.*)\)$/s
const HELD_ALONE = /^=FILEN\.HELD\(\d+\)$/

// FILEN.HELD(id): the result held under `id`. It is recalculated at each inserted or deleted row or column, which is
// a held result's inputs changing. FILEN.HELD(id, formula): the same, the formula it stands in for kept beside it,
// never calculated: the engine moves its references with the cells and recalculates the held result when what it
// reads changes.
class HeldResultPlugin extends FunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		[HELD]: {
			method: "held",
			parameters: [{ argumentType: FunctionArgumentType.ANY }, { argumentType: FunctionArgumentType.ANY, optionalArg: true }],
			isDependentOnSheetStructureChange: true
		}
	}

	held(ast: { readonly args: readonly { readonly value?: unknown }[] }, state: { readonly formulaAddress: SimpleCellAddress }): unknown {
		const id = ast.args[0]?.value

		return running === null || typeof id !== "number" ? new CellError(ErrorType.VALUE) : running(id, state.formulaAddress)
	}
}

let registered = false

function registerHeld(): void {
	if (registered) return

	HyperFormula.registerFunctionPlugin(HeldResultPlugin, { enGB: { [HELD]: HELD } })
	registerSheetFunctions()
	guardFunctionPlugins()
	installCompactGraph(LICENSE_KEY)
	installWholeRanges(LICENSE_KEY)
	installSparseRanges(LICENSE_KEY)
	installSharedRanges(LICENSE_KEY)
	installExactSearch(LICENSE_KEY)
	installErrorValues(LICENSE_KEY)
	installIndirect(LICENSE_KEY)
	installLiftTracking(LICENSE_KEY)
	installCircles(LICENSE_KEY)
	installProvidedCells(LICENSE_KEY)
	installDisplayedPrecision(LICENSE_KEY)
	installHeldDates(LICENSE_KEY)
	registered = true
}

const ERROR_TYPES = new Map<string, ErrorType>(
	Object.entries(ERROR_TEXT).flatMap(([type, text]) => (text === CYCLE ? [] : [[text, type as ErrorType]]))
)

// What a formula naming a sheet the workbook does not have shows (Excel's reading of it).
const REF_ERROR = "#REF!"

function engineConfig(date1904: DateBase, locale: SheetLocale | undefined): Partial<ConfigParams> {
	return {
		licenseKey: LICENSE_KEY,
		// Ordinary formulas as Excel calculates them: a range where one value is expected meets the
		// formula's row or column. Array-evaluating calls are marked with ARRAYFORMULA (refs/formulaRefs.ts).
		useArrayArithmetic: false,
		// A sheet's cells are held densely (one slot per cell of its used rectangle) only when they fill most of
		// it: by default HyperFormula always does, so one value far right and one far down need gigabytes.
		chooseAddressMappingPolicy: new DenseSparseChooseBasedOnThreshold(0.8),
		maxRows: MAX_ROWS,
		maxColumns: MAX_COLUMNS,
		// Excel's serial dates (1900-02-29 included, counted from 1904, or a Strict workbook's plain count from
		// 1899-12-30: numfmt/date.ts), whitespace and empty-cell arithmetic.
		leapYear1900: date1904 === false,
		nullDate:
			date1904 === true
				? { year: 1904, month: 1, day: 1 }
				: date1904 === ISO_1900
					? { year: 1899, month: 12, day: 30 }
					: { year: 1899, month: 12, day: 31 },
		ignoreWhiteSpace: "any",
		evaluateNullToZero: true,
		// Text dates and times as the session's locale reads them (textDates.ts), in place of the engine's formats.
		dateFormats: [],
		timeFormats: [],
		parseDateTime: textDateParser(locale),
		// Results to 15 significant digits, Excel's precision ("Excel specifications and limits"); the engine's own
		// default keeps 11.
		precisionRounding: 14,
		// Text compares without case but with accents, as Excel's does: "é" is not "e" (support.microsoft.com MATCH,
		// SUMIF and EXACT read case alone as alike).
		accentSensitive: true,
		// The engine's tolerance for sums and comparisons, relative: two numbers Excel tells apart at 15 significant
		// digits (1.0000000000001 and 1) stay apart. Excel's own floating-point note.
		precisionEpsilon: 1e-15,
		// Undo is the document's own; the engine's would hold copies of what each operation replaced.
		undoLimit: 0
	}
}

// Links the sheets one formula reads whole columns or rows of together (wholeRanges.ts): false where it refuses to, as
// the whole ranges already read would read past MAX_RANGE_CELLS once they end together.
interface WholeLink {
	add(sheets: ReadonlySet<string>): boolean
}

// A whole column (row) range a defined name reads, through the names it names in turn: its sheet's name and how many
// columns (rows) it spans; or, with `block`, a block of more than one cell it reads.
interface NamedWhole {
	readonly sheet: string
	readonly columns: boolean
	readonly span: number
	readonly block?: { readonly first: number; readonly rows: number; readonly cols: number }
}

// The most cells a sheet's whole-column (whole-row) references may read in all at one recalculation, once a cell
// written far past the cells they cover makes them reach that far (about four seconds of the engine's reading).
const MAX_SHEET_READS = 8_388_608

// One past the last row and column of a sheet that holds anything.
interface SheetExtent {
	readonly name: string
	readonly height: number
	readonly width: number
}

// A whole column (row) range a formula reads: wholeReadCells of it, its sheet's extent read through `extentOf`.
interface WholeRead {
	readonly sheet: SheetExtent
	readonly columns: boolean
	readonly span: number
}

interface Unreadable {
	// Told of each whole column (row) range read: its sheet and the columns (rows) it spans.
	readonly reach?: (sheet: string, cols: number, rows: number) => void
	// Told of the blocks past MAX_RANGE_CELLS of a formula given: their sheet, the most columns one spans and the rows of
	// each.
	readonly block?: (sheet: string, cols: number, spans: readonly RowSpan[]) => void
	// Whether smaller blocks of a sheet's rows `first` to `last` are cut short with a block past MAX_RANGE_CELLS spanning
	// them (wholeRanges.ts): a formula pairing one with a range of other rows is not given.
	readonly cut?: (sheet: string, first: number, last: number) => boolean
	// Where given, the rows of smaller blocks a formula reads beside ranges of other rows are added to it and left for
	// `cut` to be asked once every formula is read.
	readonly pairing?: BlockSpan[]
	// Sheets (upper-case names) whose whole columns and rows no formula is given.
	readonly heavy?: ReadonlySet<string>
	readonly link?: WholeLink
	// The whole ranges the defined names a formula names read; none without defined names.
	readonly named?: ((names: readonly string[], own: number) => NamedWhole[]) | undefined
	// The extent a sheet's whole ranges read to: the most of the sheets whose whole ranges end with its (wholeRanges.ts).
	readonly extentOf?: (sheet: SheetExtent) => Extent
	// Where given, the whole ranges read are added to it and left unchecked (wholeReadsPast), for a check once every
	// formula is linked; `reach` is not told of them.
	readonly deferred?: WholeRead[]
}

// Whether the engine would read a whole range past MAX_RANGE_CELLS.
function wholeReadsPast(read: WholeRead, extentOf: (sheet: SheetExtent) => Extent = sheet => sheet): boolean {
	const extent = extentOf(read.sheet)

	return wholeReadCells(read.columns, read.span, extent.height, extent.width) > MAX_RANGE_CELLS
}

// A block's first and last rows.
interface RowSpan {
	readonly first: number
	readonly last: number
}

// A block's sheet and first and last rows.
interface BlockSpan extends RowSpan {
	readonly sheet: SheetExtent
}

// The blocks of more than one cell a formula reads: the first past MAX_RANGE_CELLS, with the most columns one of them
// spans; the rows of each one past it (`spans`) and of each smaller one of more than one row (`smaller`); and whether it
// reads any other range (a reference computed as it runs, a table's).
interface HugeBlocks {
	huge: { readonly sheet: SheetExtent; readonly rows: number; cols: number } | null
	readonly spans: BlockSpan[]
	readonly smaller: BlockSpan[]
	readonly ranged: boolean
}

// Takes a block of `rows` by `cols` cells of `sheet` from row `first` a formula reads into `blocks`: false where it is
// past what the engine reads (blockRead), or is past MAX_RANGE_CELLS beside one of another sheet or of other rows (both
// cut short to their sheet's end, they would no longer pair as Excel pairs them).
function takeBlock(blocks: HugeBlocks, sheet: SheetExtent, first: number, rows: number, cols: number): boolean {
	if (rows * cols <= MAX_RANGE_CELLS) {
		// One row is never cut short: it pairs along its columns alone.
		if (rows > 1) blocks.smaller.push({ sheet, first, last: first + rows - 1 })

		return true
	}

	if (blockRead(rows, cols, sheet.height) * cols > MAX_RANGE_CELLS) return false

	const huge = blocks.huge

	if (huge === null) blocks.huge = { sheet, rows, cols }
	else if (huge.sheet !== sheet || huge.rows !== rows) return false
	else huge.cols = Math.max(huge.cols, cols)

	blocks.spans.push({ sheet, first, last: first + rows - 1 })

	return true
}

// Whether every smaller block of more than one row a formula reads beside its blocks past MAX_RANGE_CELLS spans the
// rows of one of them on its sheet: the engine cuts those short as it cuts the large one (wholeRanges.ts), so they pair.
function smallerPair(blocks: HugeBlocks): boolean {
	return blocks.smaller.every(block => blocks.spans.some(span => sameSpan(span, block)))
}

// A sheet's (upper-case name) rows `first` to `last` as one key.
function spanName(sheet: string, first: number, last: number): string {
	return `${sheet}|${String(first)}|${String(last)}`
}

function sameSpan(one: BlockSpan, other: BlockSpan): boolean {
	return one.sheet === other.sheet && one.first === other.first && one.last === other.last
}

type GraphVertex = Parameters<HyperFormula["dependencyGraph"]["graph"]["adjacentNodes"]>[0]

// Where a formula vertex is (a defined name's on a sheet below 0); null for any other vertex.
function formulaAddress(vertex: GraphVertex, service: unknown): SimpleCellAddress | null {
	const formula = vertex as { getAddress?: (service: unknown) => SimpleCellAddress }

	return typeof formula.getAddress === "function" ? formula.getAddress(service) : null
}

// The sheet a formula vertex is on, its place not brought up to date with the rows and columns moved.
function formulaSheet(vertex: GraphVertex): number | undefined {
	return (vertex as unknown as { readonly cellAddress?: SimpleCellAddress }).cellAddress?.sheet
}

// Whether a value the engine calculated is the reference `range`.
function sameRange(value: unknown, range: PluginRange): boolean {
	const given = value instanceof SimpleRangeValue ? value.range : undefined

	return (
		given !== undefined &&
		given.sheet === range.sheet &&
		given.start.row === range.start.row &&
		given.start.col === range.start.col &&
		given.end.row === range.end.row &&
		given.end.col === range.end.col
	)
}

// Why the engine is not given a formula: it names a sheet the workbook lacks ("sheet": the engine would keep a
// placeholder for it, and fails on the cell when it is written next), or a range past what the engine can read
// ("range"): a block read past MAX_RANGE_CELLS as far as its sheet's cells reach (wholeRanges.ts blockRead), a block
// past it beside any other range it would no longer pair with once cut short (another sheet's, one of other rows, a
// smaller block of more than one row not spanning its rows on its sheet, a whole column or row, a reference computed as
// it runs), a smaller block cut short with such a block (`cut`) beside a range of other rows, a whole column or row
// read past it, directly
// or through a defined name (wholeReadsPast), or of a sheet in `heavy`. Null when it is given.
function unreadable(content: unknown, sheets: readonly SheetExtent[], own: number, options: Unreadable = {}): "sheet" | "range" | null {
	if (typeof content !== "string" || !content.startsWith("=") || content.startsWith(`=${HELD}(`)) return null

	const { reach, heavy, link, named, extentOf, deferred, cut, pairing } = options
	// A formula naming no other sheet and no range reads whole columns only through defined names.
	const plain = !content.includes("!") && !content.includes(":")

	if (plain && named === undefined) return null

	const inputs = formulaInputs(content.slice(1))
	const wholes: WholeRead[] = []
	const blocks: HugeBlocks = { huge: null, spans: [], smaller: [], ranged: inputs.dynamic || inputs.tables.length > 0 }
	const block = (sheet: SheetExtent, first: number, rows: number, cols: number): boolean => takeBlock(blocks, sheet, first, rows, cols)

	for (const read of named === undefined || inputs.names.length === 0 ? [] : named(inputs.names, own)) {
		const sheet = sheets.find(known => sameSheet(known.name, read.sheet))

		if (sheet === undefined) continue
		if (read.block === undefined) wholes.push({ sheet, columns: read.columns, span: read.span })
		else if (!block(sheet, read.block.first, read.block.rows, read.block.cols)) return "range"
	}

	if (!plain) {
		for (const ref of inputs.refs) {
			// The engine has no 3-D references: one left here is not spelled sheet by sheet (spanned).
			if (ref.lastSheet !== null) return "sheet"

			const first = ref.sheet === null ? sheets[own] : sheets.find(sheet => sameSheet(sheet.name, ref.sheet ?? ""))

			if (first === undefined) return "sheet"

			const area = ref.area

			if (!area.range && area.kind === "cell") continue

			const cols = Math.abs(area.endCol - area.startCol) + 1
			const rows = Math.abs(area.endRow - area.startRow) + 1

			// A block of cells is read address by address, past the sheet's own cells too: its whole size counts, unless it
			// is past MAX_RANGE_CELLS, read then only as far as its sheet's cells reach.
			if (area.kind === "cell") {
				if (!block(first, Math.min(area.startRow, area.endRow), rows, cols)) return "range"

				continue
			}

			wholes.push({ sheet: first, columns: area.kind === "cols", span: area.kind === "cols" ? cols : rows })
		}
	}

	if (blocks.huge !== null) {
		if (blocks.ranged || wholes.length > 0 || !smallerPair(blocks)) return "range"

		options.block?.(blocks.huge.sheet.name, blocks.huge.cols, blocks.spans)

		return null
	}

	// Smaller blocks beside ranges of other rows: one cut short would no longer pair with them.
	const [lead] = blocks.smaller

	if (lead !== undefined && (blocks.ranged || wholes.length > 0 || blocks.smaller.some(block => !sameSpan(block, lead)))) {
		if (pairing !== undefined) appendAll(pairing, blocks.smaller)
		else if (cut !== undefined && blocks.smaller.some(block => cut(block.sheet.name, block.first, block.last))) return "range"
	}

	if (wholes.length === 0) return null
	if (heavy !== undefined && wholes.some(read => heavy.has(read.sheet.name.toUpperCase()))) return "range"
	// The sheets whose whole columns or rows this formula reads end together.
	if (link !== undefined && !link.add(new Set(wholes.map(read => read.sheet.name)))) return "range"

	// Deferred, the caller tells `reach` of the reads once they pass.
	if (deferred !== undefined) {
		appendAll(deferred, wholes)

		return null
	}

	if (wholes.some(read => wholeReadsPast(read, extentOf))) return "range"
	if (reach !== undefined) reachAll(wholes, reach)

	return null
}

// Tells `reach` what each whole range would read were its sheet to reach its last row or column.
function reachAll(reads: readonly WholeRead[], reach: (sheet: string, cols: number, rows: number) => void): void {
	for (const read of reads) reach(read.sheet.name, read.columns ? read.span : 0, read.columns ? 0 : read.span)
}

// Whether a defined name's expression (scoped to grid sheet `scope`, or none) reads a block of cells past
// MAX_RANGE_CELLS as far as its sheet's cells reach (`extentOf`, by grid sheet index; wholeRanges.ts blockRead), as
// unreadable holds a formula for: the engine reads a name's block address by address when it builds and exports it so
// at every recalculation (a print area of entire rows would take gigabytes). A block on a sheet whose extent is not
// known counts whole. This is the one check of it: refusedNames refuses such a name, and what reads it keeps its
// result, as a formula reading the block itself does.
function readsPastRangeCells(
	expression: string,
	sheets: readonly string[],
	scope: number | undefined,
	extentOf: ((sheet: number) => Extent | undefined) | undefined
): boolean {
	if (!expression.includes(":")) return false

	return formulaInputs(expression).refs.some(({ area, sheet }) => {
		if (area.kind !== "cell") return false

		const rows = Math.abs(area.endRow - area.startRow) + 1
		const cols = Math.abs(area.endCol - area.startCol) + 1

		if (rows * cols <= MAX_RANGE_CELLS) return false

		const index = sheet === null ? (scope ?? -1) : sheets.findIndex(name => sameSheet(name, sheet))
		const extent = index < 0 ? undefined : extentOf?.(index)

		return extent === undefined || blockRead(rows, cols, extent.height) * cols > MAX_RANGE_CELLS
	})
}

// Whether a formula reads its own cell (a reference to it, or a range holding it, on its own sheet): a circle, whatever
// the other cells hold. Its own cell's name in the text is looked for first, so most formulas are not parsed.
function readsItself(content: unknown, own: number, row: number, col: number, sheets: readonly string[]): boolean {
	if (typeof content !== "string" || !content.startsWith("=")) return false

	const text = content.includes("$") ? content.replaceAll("$", "") : content
	const name = cellName(row, col)
	let at = text.toUpperCase().indexOf(name)

	for (; at >= 0; at = text.toUpperCase().indexOf(name, at + 1)) {
		const before = text.charCodeAt(at - 1)
		const after = text.charCodeAt(at + name.length)

		if (!(before >= 65 && before <= 90) && !(before >= 97 && before <= 122) && !(after >= 48 && after <= 57)) break
	}

	if (at < 0) return false

	return formulaInputs(content.slice(1)).refs.some(ref => {
		if (ref.lastSheet !== null || (ref.sheet !== null && !sameSheet(ref.sheet, sheets[own] ?? ""))) return false

		const area = ref.area

		if (area.kind === "cols") return col >= Math.min(area.startCol, area.endCol) && col <= Math.max(area.startCol, area.endCol)
		if (area.kind === "rows") return row >= Math.min(area.startRow, area.endRow) && row <= Math.max(area.startRow, area.endRow)

		return (
			row >= Math.min(area.startRow, area.endRow) &&
			row <= Math.max(area.startRow, area.endRow) &&
			col >= Math.min(area.startCol, area.endCol) &&
			col <= Math.max(area.startCol, area.endCol)
		)
	})
}

// The functions Excel takes 3-D references in ("Create a reference to the same cell range on multiple worksheets").
const SPAN_FUNCTIONS: ReadonlySet<string> = new Set([
	"SUM",
	"AVERAGE",
	"AVERAGEA",
	"COUNT",
	"COUNTA",
	"MAX",
	"MAXA",
	"MIN",
	"MINA",
	"PRODUCT",
	"STDEV",
	"STDEVA",
	"STDEVP",
	"STDEVPA",
	"STDEV.S",
	"STDEV.P",
	"VAR",
	"VARA",
	"VARP",
	"VARPA",
	"VAR.S",
	"VAR.P"
])

// Text that may hold a 3-D reference: a colon before a sheet prefix's "!", in quotes ('Jan:Mar (2)'!A1) or not.
const MAY_SPAN = /:[^(),']*!|'(?:[^':]|'')*:(?:[^']|'')*'!/

// A formula with its 3-D references spelled sheet by sheet over the workbook's sheets in order, which the engine
// reads; as given when it has none, or one it cannot be spelled for (unreadable holds it then). The sheets it spans
// change only where the engine is built again (a sheet moved or deleted) or at an end (an added sheet, a removed last
// one, whose references the engine makes #REF!), and a renamed one keeps its place.
function spanned<T>(content: T, sheets: readonly string[]): T | string {
	if (typeof content !== "string" || !content.startsWith("=") || !MAY_SPAN.test(content)) return content

	const text = spannedReferences(content.slice(1), sheets, SPAN_FUNCTIONS)

	return text === null ? content : `=${text}`
}

// Whether a cell's formula is given to the engine again when rows or columns move (respan): one with a 3-D reference
// spelled sheet by sheet (`given`, spanned), or with an OFFSET the engine resolved as it parsed.
function givenAgain(content: unknown, given: unknown): content is string {
	return typeof content === "string" && content.startsWith("=") && (given !== content || holdsFixedOffset(content))
}

// What a formula the engine is not given shows when its file stored no result.
function unreadableShows(reason: "sheet" | "range"): RawCellContent {
	return reason === "sheet" ? REF_ERROR : UNPARSEABLE
}

// A cell's value, also while evaluation is held (the engine refuses to read one then): as last calculated.
function heldValue(engine: HyperFormula, address: SimpleCellAddress): ReturnType<HyperFormula["getCellValue"]> {
	if (!engine.isEvaluationSuspended()) return engine.getCellValue(address)

	const serialization = (engine as unknown as { _serialization?: { getCellValue(address: SimpleCellAddress): unknown } })._serialization

	if (serialization === undefined) throw new Error("spreadsheet: no engine serialization")

	return serialization.getCellValue(address) as ReturnType<HyperFormula["getCellValue"]>
}

// Two calls' results as one, the later one's for a cell it names too.
function joined(earlier: readonly RecalculatedCell[], later: readonly RecalculatedCell[]): RecalculatedCell[] {
	if (earlier.length === 0) return [...later]

	const at = (cell: RecalculatedCell): string => `${String(cell.sheet)},${String(cell.row)},${String(cell.col)}`
	const all = new Map(earlier.map(cell => [at(cell), cell]))

	for (const cell of later) all.set(at(cell), cell)

	return [...all.values()]
}

// A sheet's contents as the engine writes them back, each row up to its last cell. getSheetSerialized fills every row
// to the sheet's width and height, which a cell at the grid's far edge makes past what memory holds.
function serializedSheet(engine: HyperFormula, id: number): RawCellContent[][] {
	const rows: RawCellContent[][] = []
	const write = (address: SimpleCellAddress): void => {
		const content = engine.getCellSerialized(address)

		if (content === null || content === undefined) return

		while (rows.length <= address.row) rows.push([])

		const row = rows[address.row] as RawCellContent[]

		while (row.length < address.col) row.push(null)

		row[address.col] = content
	}
	const mapping = engine.dependencyGraph.addressMapping

	for (const [address] of mapping.sheetEntries(id)) write(address)

	providedSheet(mapping, id)?.forEach((row, col) => write({ sheet: id, row, col }))

	return rows
}

// A value the engine gave, as content holding it: text kept as text, an error as its text.
function rawValue(value: unknown): RawCellContent | undefined {
	if (value instanceof DetailedCellError) return exported(value) ?? undefined
	if (typeof value === "string") return `'${value}`

	return typeof value === "number" || typeof value === "boolean" ? value : undefined
}

// A held result as the engine's functions give it: text without the apostrophe that keeps it text, an error
// text as the error.
function heldInterpreterValue(value: RawCellContent): number | string | boolean | CellError {
	if (typeof value === "number" || typeof value === "boolean") return value
	if (typeof value !== "string") return 0
	if (value.startsWith("'")) return value.slice(1)

	const type = ERROR_TYPES.get(value)

	if (type !== undefined) return new CellError(type)

	return GENERIC_ERRORS.has(value) ? new CellError(ErrorType.ERROR, value) : value
}

export class FormulaEngine {
	private engine!: HyperFormula
	// The build a deferred constructor left (buildSteps).
	private unbuilt: Generator<void, void> | null = null
	// Grid sheet index (worksheets only, as the grid lists them) → engine sheet id.
	private readonly sheetIds: number[] = []
	// Held results by id (FILEN.HELD's first argument), as the engine's functions give them.
	private readonly heldValues: (number | string | boolean | CellError)[] = []
	private readonly held: ((sheet: number, row: number, col: number, holds?: boolean) => void) | undefined
	// The dynamic arrays and data tables an edit left giving UNMODELED, held at what they gave last with their formula
	// kept beside (FILEN.HELD(id, formula)), by id: where the held result was last calculated, and whether it was since
	// (what the formula reads changed), so the formula is tried again.
	private readonly unmodeled = new Map<number, { address: SimpleCellAddress; due: boolean }>()
	// The cells whose formula was tried again in this follow, by changeKey: the id each is held under again.
	private readonly retried = new Map<string, number>()
	private readonly config: Partial<ConfigParams>
	// Per sheet (upper-case name), the widest span of columns a formula reads to the sheet's last row, and of rows it
	// reads to its last column: what a cell written past the sheet's reach makes the engine read.
	private readonly reaches = new Map<string, { cols: number; rows: number }>()
	private readonly reach = (sheet: string, cols: number, rows: number): void => {
		const key = sheet.toUpperCase()
		const known = this.reaches.get(key)

		this.reaches.set(key, { cols: Math.max(known?.cols ?? 0, cols), rows: Math.max(known?.rows ?? 0, rows) })
	}
	// Per sheet (upper-case name), the most columns a block past MAX_RANGE_CELLS given to the engine spans: it reads as
	// many rows as the sheet's cells reach (wholeRanges.ts blockRead), past MAX_RANGE_CELLS once they reach far enough.
	private readonly blocks = new Map<string, number>()
	private readonly block = (sheet: string, cols: number, spans: readonly RowSpan[]): void => {
		const key = sheet.toUpperCase()

		this.blocks.set(key, Math.max(this.blocks.get(key) ?? 0, cols))

		for (const span of spans) {
			const name = spanName(key, span.first, span.last)

			if (this.cutSpans.has(name)) continue

			this.cutSpans.add(name)
			this.newlyCut.push({ sheet: key, first: span.first, last: span.last })
		}

		// The smaller blocks of its rows are cut short with it from the next calculation on.
		this.whole.blocksGiven()
	}
	// The rows of the blocks past MAX_RANGE_CELLS given to the engine (spanName), as given.
	private readonly cutSpans = new Set<string>()
	// Those first given since a build read every formula or holdPairsCut last ran: the formulas given before that pair a
	// smaller block of those rows with a range of other rows are held then.
	private readonly newlyCut: { readonly sheet: string; readonly first: number; readonly last: number }[] = []
	// Whether smaller blocks of a sheet's rows are cut short with a block past MAX_RANGE_CELLS (unreadable's `cut`): its
	// rows as given, or as its engine holds them now (rows moved since).
	private readonly cut = (sheet: string, first: number, last: number): boolean => {
		if (this.cutSpans.size === 0) return false
		if (this.cutSpans.has(spanName(sheet.toUpperCase(), first, last))) return true

		const id = this.engine.getSheetId(sheet)

		return (
			id !== undefined &&
			this.whole.spansHuge(this.engine.dependencyGraph, { sheet: id, start: { row: first, col: 0 }, end: { row: last, col: 0 } })
		)
	}
	// The held results recalculated while an edit is recorded (their inputs changed), by changeKey.
	private recorded: Map<string, SimpleCellAddress> | null = null
	// Sets made while evaluation is held (holdEvaluation): their cells, recalculated together at releaseEvaluation.
	private deferred: {
		readonly own: Set<string>
		// Of `own`, those set since the caller held evaluation, not those manual calculation had left waiting then.
		held: Set<string>
		readonly pending: Pending[]
		// Sheet index, row, col of each cell set.
		readonly written: number[]
		results: RecalculatedCell[]
		// Held for manual calculation (setManual): sets of values alone, held across calls until one needs it calculated.
		manual: boolean
		// A set wrote a formula (or a dynamic array's cell): releaseEvaluation calculates even under manual calculation.
		formulas: boolean
	} | null = null
	// Under manual calculation (calcPr calcMode="manual", ECMA-376 Part 1 §18.2.2) sets of values leave evaluation held,
	// nothing reading them recalculated, until a call needs it: a formula set, a move or other change of the workbook's
	// structure (calculated as part of it, its results its own), or releaseManual (Calculate Now). Values read meanwhile
	// are the formulas' as last calculated, as Excel's are.
	private manual = false
	// Whether a row is shown, hidden or hidden by a filter (functions/plugin.ts ROW_*), by grid sheet index: what
	// SUBTOTAL and AGGREGATE leave out.
	private readonly rows: ((sheet: number, row: number) => number) | undefined
	private readonly blocking: ((sheet: number, range: SpillRange) => boolean) | undefined
	private readonly shownFormula: ((sheet: number, row: number, col: number) => string | null) | undefined
	// What CELL, INFO and INDIRECT read of the workbook besides values.
	private readonly info: EngineInfo | null
	private readonly calcA1: boolean
	// Defined names the workbook holds but the engine was not given (upper case): INDIRECT of one keeps the file's result.
	private readonly withheld: ReadonlySet<string>
	// The cells whose formula calls SUBTOTAL, AGGREGATE or GETPIVOTDATA, by engine sheet id (cellKey(row, col)):
	// calculated again when rows are hidden or shown (rowsChanged), or pivot tables change (pivotsChanged).
	private readonly totals = new Map<number, Set<number>>()
	// Those whose formula calls GETPIVOTDATA: the calls GETPIVOTDATA answers (one reached otherwise, through a defined
	// name, would not be calculated again; it keeps the file's result).
	private readonly pivotCells = new Map<number, Set<number>>()
	// The pivot table covering a cell (grid sheet index), which GETPIVOTDATA reads (functions/pivotData.ts).
	private readonly pivots: ((sheet: number, row: number, col: number) => PivotSnapshot | null | undefined) | undefined
	// The references into other workbooks its formulas call FILEN.EXTERNAL with (functions/external.ts).
	private readonly external: ExternalAreas | null
	// Under precision as displayed, a formula's number as its cell shows it (displayedPrecision.ts); null otherwise.
	private displayed: DisplayedNumber | null = null
	// The cells given a formula with a 3-D reference spelled sheet by sheet (spanned), by engine sheet id
	// (cellKey(row, col)): the formula as written, given again when rows or columns of a sheet it spans move,
	// where the engine would move that sheet's part of the span alone. Those with an OFFSET the engine resolved as it
	// parsed too, given again where the cells between its reference and its result moved (repositionedOffsets).
	private readonly spans = new Map<number, Map<number, string>>()
	// The formula vertices that calculated SHEET or SHEETS: their results follow the sheets' order and count.
	private readonly sheetReaders = new Set<SheetReader>()
	// How many sheetReaders held after they were last pruned of the vertices the engine let go of: a formula given
	// again, cleared or deleted leaves its old vertex here until the set grows past twice this (pruneSheetReaders), so
	// no more of them are held than live ones were then. Infinity while a build calculates: the engine is not yet
	// this.engine, and every reader is its own.
	private sheetReadersKept = Infinity
	// Each engine sheet id's grid index while the first build calculates (sheetIds is filled after it).
	private building: number[] | null = null
	// The first build's sheets while it calculates (the registries of noted cells are filled after it).
	private buildingSheets: readonly EngineSheet[] | null = null
	// Where its whole-column and whole-row references end (wholeRanges.ts).
	private readonly whole = new WholeRanges()
	// The defined names by scope (grid sheet index, -1 for the workbook's) and upper-case name: copies of the caller's,
	// their text moved with the rows, columns and sheet names it reads (shiftNames), as the engine moves its own.
	private readonly definedNames = new Map<string, EngineName>()
	// Each deletion, oldest first, one that cut no name too (so the undo of a later deletion of the same rows takes its
	// own record, never an earlier one's): its grid sheet index, the edit, and by name key each name it cut (#REF!) as it
	// was before it and the text it left. Put back by the insert its caller marks as undoing it (the rows come back, the
	// #REF! does not), where the name still reads what the deletion left; edits between keep them (undo runs last first,
	// so what came after the deletion is undone by then).
	private readonly cutNames: CutNames[] = []
	// The workbook's sheet names in grid order, for the names' own references.
	private sheetNames: readonly string[] = []
	// The dynamic-array formulas by changeKey of their cell (writeSpills).
	private readonly spills = new Map<string, Spill>()
	// Whether what dynamic arrays calculate is written (not while the engine is built from the file).
	private spilling = false
	private readonly spillHost: SpillHost = {
		owned: anchor => {
			const entry = this.spills.get(changeKey(anchor))

			// Before the build has its values, the cells it spills over are its whatever they hold.
			return entry === undefined
				? undefined
				: {
						size: entry.size,
						values: entry.values.length === 0 ? undefined : entry.values,
						unsettled: entry.unsettled !== undefined
					}
		},
		measured: (anchor, size) => {
			const unsettled = this.spills.get(changeKey(anchor))?.unsettled

			if (unsettled !== undefined) unsettled.size = size
		},
		spilled: (anchor, values, blocked) => {
			const key = changeKey(anchor)
			let entry = this.spills.get(key)

			if (entry === undefined) {
				entry = { address: anchor, size: { rows: 1, cols: 1 }, values: [[0]], next: undefined }
				this.spills.set(key, entry)
			}

			entry.next = { values, blocked }
		},
		blocks: (anchor, rows, cols) => {
			const sheet = this.building === null ? this.sheetIndex(anchor.sheet) : (this.building[anchor.sheet] ?? -1)

			return (
				sheet >= 0 &&
				this.blocking?.(sheet, {
					startRow: anchor.row,
					startCol: anchor.col,
					endRow: anchor.row + rows - 1,
					endCol: anchor.col + cols - 1
				}) === true
			)
		}
	}
	// What each INDIRECT call read at its last calculation (by changeKey of its cell), the run that was, and whether it
	// asked for a table.
	private readonly indirectReads = new Map<
		string,
		{ address: SimpleCellAddress; vertex: unknown; reads: IndirectRead[]; run: number; table?: true }
	>()
	// Each top-level run of the engine's (run), counted.
	private runs = 0
	// The random numbers drawn while what dynamic arrays spill is followed (following); null otherwise.
	private draws: Draws | null = null
	// While an engine is built (this.engine is not it yet).
	private inBuild = false
	// A sheet was added, renamed or removed: what INDIRECT names by sheet name may be another sheet's now, so every
	// INDIRECT calculates again at the next recalculation.
	private sheetsChanged = false
	private depth = 0
	// While a formula written to no cell calculates (unwritten): what its INDIRECT reads is no cell's.
	private loose = false
	// The workbook's iterative calculation; null: circles show 0 and are reported (circularCells).
	private readonly iteration: EngineIteration | null
	// The formula vertices on circles the engine calculated (iteration.ts), and those held at their stored results
	// because they were on one (failure): what circularCells reports, not iterating.
	private readonly cycled = new Set<object>()
	private readonly heldCircles = new Set<object>()
	// Counts each change to the circular cells; whether a circle was met that was not one before (circularChange).
	private circleVersion = 0
	private introduced = false
	// While the engine is built: the value a circle's formula starts from (the file's result, the old engine's).
	private seeds: ((address: SimpleCellAddress) => unknown) | null = null
	private readonly circles: CircleHost
	private readonly indirect: IndirectHost = {
		name: (name, own) => {
			const sheet = this.building === null ? this.sheetIndex(own) : (this.building[own] ?? -1)
			const upper = name.toUpperCase()
			const named = this.definedNames.get(`${String(sheet)}|${upper}`) ?? this.definedNames.get(`-1|${upper}`)

			if (named === undefined) return undefined

			const scope =
				named.scope === undefined ? own : this.building === null ? this.sheetIds[named.scope] : this.building.indexOf(named.scope)

			return { text: named.expression, sheet: scope ?? own }
		},
		table: (text, formula) => {
			const known = this.loose ? undefined : this.indirectReads.get(changeKey(formula))
			const sheet = this.building === null ? this.sheetIndex(formula.sheet) : (this.building[formula.sheet] ?? -1)

			if (known !== undefined) known.table = true
			if (sheet < 0) return undefined

			const found = this.info?.table?.(text, sheet, this.loose ? -1 : formula.row, this.loose ? -1 : formula.col)

			return typeof found === "string" ? { text: found, sheet: formula.sheet } : found
		},
		read: (address, read) => {
			if (this.loose) return

			const key = changeKey(address)
			const known = this.indirectReads.get(key)

			if (known === undefined || known.run !== this.runs) {
				// The cell's formula as calculated now: written over, it is another (followRound lets go of it).
				const vertex = this.inBuild ? null : this.engine.dependencyGraph.addressMapping.getCell(address)

				this.indirectReads.set(key, { address, vertex, reads: read === null ? [] : [read], run: this.runs })
			} else if (read !== null) known.reads.push(read)
		},
		formula: at => {
			const shown = this.shownFormula

			if (shown === undefined) return null

			const sheet = this.building === null ? this.sheetIndex(at.sheet) : (this.building[at.sheet] ?? -1)

			return sheet < 0 ? null : shown(sheet, at.row, at.col)
		},
		calcA1: () => this.calcA1,
		withheld: name => this.withheld.has(name.toUpperCase()),
		readers: () => this.indirectReads.values(),
		position: id => (this.building === null ? this.sheetIndex(id) : (this.building[id] ?? -1)),
		sheetReader: vertex => {
			this.sheetReaders.add(vertex)

			if (this.sheetReaders.size > 2 * this.sheetReadersKept) this.pruneSheetReaders()
		},
		cell: at => {
			const info = this.info

			if (info === null) return null

			const sheet = this.building === null ? this.sheetIndex(at.sheet) : (this.building[at.sheet] ?? -1)

			return sheet < 0 ? null : info.cell(sheet, at.row, at.col)
		},
		fileName: () => this.info?.fileName() ?? "",
		manual: () => this.manual
	}
	// Links sheets as a build reads them: what reads past MAX_RANGE_CELLS once they end together is held after every
	// formula is linked.
	private readonly link: WholeLink = {
		add: sheets => {
			if (sheets.size > 1) this.whole.link([...sheets])

			return true
		}
	}

	// Links sheets as an edit writes a formula: refused where a whole range already given to the engine would read past
	// MAX_RANGE_CELLS once they end together.
	private readonly editLink: WholeLink = {
		add: sheets => {
			if (sheets.size < 2) return true

			const graph = this.engine.dependencyGraph
			const members = new Set<string>()
			let height = 0
			let width = 0

			this.sheetIds.forEach((id, index) => {
				const name = this.sheetNames[index] ?? ""

				if (![...sheets].some(sheet => this.whole.linked(sheet, name))) return

				const extent = this.whole.extent(graph, id)

				members.add(name.toUpperCase())
				height = Math.max(height, extent.height)
				width = Math.max(width, extent.width)
			})

			// One sheet of each group the formula reads: more than one, and the groups end together from now on.
			const groups = [...sheets].filter((sheet, index, all) => all.findIndex(other => this.whole.linked(other, sheet)) === index)

			if (groups.length > 1 && this.readsPast(members, height, width)) return false

			this.whole.link([...sheets])

			return true
		}
	}

	// The whole ranges defined names read, as a formula naming them on sheet `own` reads them.
	private readonly namedReads = (names: readonly string[], own: number): NamedWhole[] => {
		const seen = new Set<EngineName>()

		return names.flatMap(name => this.namedWhole(name, own, seen))
	}

	// The whole columns and rows, and blocks, a defined name reads, through the names it names in turn.
	private namedWhole(name: string, own: number, seen: Set<EngineName>): NamedWhole[] {
		const named = this.definedNames.get(`${String(own)}|${name}`) ?? this.definedNames.get(`-1|${name}`)

		if (named === undefined || seen.has(named)) return []

		seen.add(named)

		const at = named.scope ?? own
		const inputs = formulaInputs(named.expression)
		const reads: NamedWhole[] = []

		for (const ref of inputs.refs) {
			const area = ref.area

			if ((area.kind === "cell" && !area.range) || ref.lastSheet !== null) continue

			const sheet = ref.sheet === null ? this.sheetNames[at] : this.sheetNames.find(known => sameSheet(known, ref.sheet ?? ""))

			if (sheet === undefined) continue

			const cols = Math.abs(area.endCol - area.startCol) + 1
			const rows = Math.abs(area.endRow - area.startRow) + 1

			if (area.kind === "cell")
				reads.push({ sheet, columns: false, span: 0, block: { first: Math.min(area.startRow, area.endRow), rows, cols } })
			else reads.push({ sheet, columns: area.kind === "cols", span: area.kind === "cols" ? cols : rows })
		}

		for (const inner of inputs.names) appendAll(reads, this.namedWhole(inner, at, seen))

		return reads
	}

	// What unreadable reads defined names with: none without them.
	private named(): Unreadable["named"] {
		return this.definedNames.size > 0 ? this.namedReads : undefined
	}

	// Each sheet's extent as its whole ranges read it: the most of the sheets linked with it (wholeRanges.ts), read once
	// the links stand.
	private linkedExtents(extents: readonly SheetExtent[]): (sheet: SheetExtent) => Extent {
		const known = new Map<SheetExtent, Extent>()

		return sheet => {
			let extent = known.get(sheet)

			if (extent === undefined) {
				let height = 0
				let width = 0

				for (const other of extents) {
					if (other !== sheet && !this.whole.linked(other.name, sheet.name)) continue

					height = Math.max(height, other.height)
					width = Math.max(width, other.width)
				}

				extent = { height, width }
				known.set(sheet, extent)
			}

			return extent
		}
	}

	// Whether a defined name's expression (scoped to a grid sheet, or none) reads a whole column or row past what the
	// engine can read: the engine reads a name's value at every recalculation, read or not.
	private nameReadsPast(
		expression: string,
		extents: readonly SheetExtent[],
		scope: number | undefined,
		extentOf: (sheet: SheetExtent) => Extent,
		block: Unreadable["block"] = this.block
	): boolean {
		return unreadable(`=${expression}`, extents, scope ?? 0, { reach: this.reach, block, named: this.named(), extentOf }) === "range"
	}

	// Whether a block past MAX_RANGE_CELLS of a sheet (engine sheet id) given to the engine would read past it once the
	// sheet's filled cells end at `height` (wholeRanges.ts blockRead: its rows to one past them, its every column).
	private blocksPast(id: number, height: number): boolean {
		const cols = this.blocks.get((this.engine.getSheetName(id) ?? "").toUpperCase())

		return cols !== undefined && (height + 1) * cols > MAX_RANGE_CELLS
	}

	// Whether the whole ranges of these sheets (upper-case names) given to the engine, as wide as the most any formula
	// reads of each (reaches), would read past MAX_RANGE_CELLS were the sheets' filled cells to end at `height` and
	// `width`.
	private readsPast(sheets: ReadonlySet<string>, height: number, width: number): boolean {
		for (const sheet of sheets) {
			const reach = this.reaches.get(sheet)

			if (
				reach !== undefined &&
				(wholeReadCells(true, reach.cols, height, width) > MAX_RANGE_CELLS ||
					wholeReadCells(false, reach.rows, height, width) > MAX_RANGE_CELLS)
			)
				return true
		}

		return false
	}

	// `held`: told of each cell this engine comes to hold on its own account (a formula it fails on), by grid sheet
	// index; with it, a formula in a circle the engine finds, or naming a sheet the workbook lacks, is held too (the
	// caller tracks what held results read).
	// `rows`: whether a row of a sheet (by grid sheet index) is shown (0), hidden (1) or hidden by a filter (2); every
	// row shown without it. `locale`: how text dates in formulas read (en-US's month first without it). `blocking`:
	// whether a range of a sheet (by grid sheet index) holds a merged cell or a table, which a dynamic array does not
	// spill over. `shownFormula`: a cell's formula (by grid sheet index) as the formula bar shows it, "=" first, or
	// null for a cell without one, which FORMULATEXT gives; it is #N/A everywhere without it (the engine's text is
	// its own rewrite of the user's). `calcA1`: the workbook came from an .ods file, whose INDIRECT also reads
	// LibreOffice's Calc A1 text (Sheet.A1). `iteration`: the workbook's iterative calculation, none without it.
	// `withheld`: the workbook's defined names left out of `names` (upper case), which INDIRECT does not take for missing.
	// `deferred`: the build is left for buildSteps to run. `pivots`: the pivot table covering a cell of a sheet (by grid
	// sheet index), null for none, undefined where the tables are not known (GETPIVOTDATA keeps the file's result).
	// `external`: the references into other workbooks FILEN.EXTERNAL reads (a formula calling it keeps its result without).
	// `displayed`: under precision as displayed, a formula's number (grid sheet index, row, col) as its cell shows it.
	// `info`: a cell's number format, protection and column width and the workbook's file name, which CELL reads
	// (#N/A for the width, General, locked and no file name without it), and its tables, which INDIRECT does.
	constructor(
		sheets: readonly EngineSheet[],
		names: readonly EngineName[],
		date1904: DateBase = false,
		held?: (sheet: number, row: number, col: number, holds?: boolean) => void,
		rows?: (sheet: number, row: number) => number,
		locale?: SheetLocale,
		blocking?: (sheet: number, range: SpillRange) => boolean,
		shownFormula?: (sheet: number, row: number, col: number) => string | null,
		calcA1 = false,
		iteration: EngineIteration | null = null,
		withheld: ReadonlySet<string> = new Set(),
		deferred = false,
		pivots?: (sheet: number, row: number, col: number) => PivotSnapshot | null | undefined,
		external: ExternalAreas | null = null,
		displayed: ((sheet: number, row: number, col: number, value: number) => number) | null = null,
		info: EngineInfo | null = null
	) {
		this.iteration =
			iteration === null
				? null
				: {
						count: Number.isFinite(iteration.count) ? Math.min(MAX_ITERATIONS, Math.max(0, Math.trunc(iteration.count))) : 100,
						delta: Number.isFinite(iteration.delta) && iteration.delta >= 0 ? iteration.delta : 0.001,
						recalculateOnLoad: iteration.recalculateOnLoad === true
					}
		this.circles = this.circleHost()
		this.calcA1 = calcA1
		this.withheld = withheld
		this.held = held
		this.rows = rows
		this.blocking = blocking
		this.shownFormula = shownFormula
		this.info = info
		this.pivots = pivots
		this.external = external
		this.setDisplayed(displayed)
		this.config = engineConfig(date1904, locale)
		this.sheetNames = sheets.map(sheet => sheet.name)

		for (const named of names) this.definedNames.set(`${String(named.scope ?? -1)}|${named.name.toUpperCase()}`, named)
		registerHeld()

		const steps = this.constructing(sheets, names, held)

		if (deferred) this.unbuilt = steps
		else drain(steps)
	}

	// The build a constructor told to defer left, to run in steps (a build sliced between the host's turns); the engine
	// is not used before they end.
	buildSteps(): Generator<void, void> {
		const steps = this.unbuilt

		if (steps === null) throw new Error("spreadsheet: engine built already")

		this.unbuilt = null

		return steps
	}

	// The engine's build a part at a time, each part in the engine's calculation context, all of them one run.
	private *buildParts(steps: Generator<void, HyperFormula>): Generator<void, HyperFormula> {
		let first = true

		for (;;) {
			const step = this.run(() => {
				this.inBuild = true

				try {
					return steps.next()
				} finally {
					this.inBuild = false
				}
			}, !first)

			first = false

			if (step.done === true) return step.value

			yield
		}
	}

	// The build, yielding every READ_PART cells read and between the parts of the engine's own build and calculation.
	private *constructing(
		sheets: readonly EngineSheet[],
		names: readonly EngineName[],
		held: ((sheet: number, row: number, col: number, holds?: boolean) => void) | undefined
	): Generator<void, void> {
		let visited = 0

		// A null-prototype record: a sheet named "__proto__" is a key like any other.
		const contents = Object.create(null) as Record<string, RawCellContent[][]>

		const extents: SheetExtent[] = sheets.map(sheet => ({
			name: sheet.name,
			height: Math.max(sheet.rows.length, sheet.extent?.height ?? 0),
			width: sheet.rows.reduce((width, row) => Math.max(width, row.length), sheet.extent?.width ?? 0)
		}))
		const missing: { sheet: number; row: number; col: number }[] = []
		const spannedCells: { sheet: number; row: number; col: number; formula: string }[] = []
		const fallbacks = sheets.map(() => new Map<number, RawCellContent>())
		// The formulas reading whole columns or rows, checked once every formula has linked the sheets it reads.
		// Formulas whose whole ranges, or smaller blocks beside ranges of other rows, are checked once every one is read.
		const wholeCells: { sheet: number; row: number; col: number; given: unknown; reads: WholeRead[]; spans: BlockSpan[] }[] = []
		const reads: WholeRead[] = []
		const spans: BlockSpan[] = []
		const throughNames = this.named()
		const settle = (sheet: number, rowIndex: number, col: number, given: unknown, reason: "sheet" | "range" | null): void => {
			const row = sheets[sheet]?.rows[rowIndex]

			if (row === undefined) return

			if (reason === null || held === undefined) {
				if (givenAgain(given, row[col])) spannedCells.push({ sheet, row: rowIndex, col, formula: given })

				return
			}

			row[col] = this.holding(new HeldResult(fallbacks[sheet]?.get(cellKey(rowIndex, col)) ?? unreadableShows(reason)))
			missing.push({ sheet, row: rowIndex, col })
		}

		for (let index = 0; index < sheets.length; index++) {
			const sheet = sheets[index] as EngineSheet

			for (const cell of sheet.formulas) {
				const row = sheet.rows[cell.row]

				if (row !== undefined && cell.content instanceof HeldResult) row[cell.col] = this.holding(cell.content)
				if (cell.fallback !== undefined) fallbacks[index]?.set(cellKey(cell.row, cell.col), cell.fallback)
			}

			for (let rowIndex = 0; rowIndex < sheet.rows.length; rowIndex++) {
				const row = sheet.rows[rowIndex] ?? []

				for (let col = 0; col < row.length; col++) {
					const given = row[col]

					// A hole of a sparse row is no cell.
					if (!(col in row)) continue

					const value = spanned(given, this.sheetNames)

					if (value !== given) row[col] = value

					reads.length = 0
					spans.length = 0

					const reason = unreadable(value, extents, index, {
						block: this.block,
						link: this.link,
						named: throughNames,
						deferred: reads,
						pairing: spans
					})

					if (reason === null && (reads.length > 0 || spans.length > 0))
						wholeCells.push({ sheet: index, row: rowIndex, col, given, reads: [...reads], spans: [...spans] })
					else settle(index, rowIndex, col, given, reason)
				}

				visited += row.length

				if (visited >= READ_PART) {
					visited = 0

					yield
				}
			}

			contents[sheet.name] = sheet.rows as RawCellContent[][]
		}

		const extentOf = this.linkedExtents(extents)

		// The names come with the build, so it calculates once. A name the engine cannot take (a print area it has
		// no syntax for) is left out: what uses it keeps the file's results (the caller holds them,
		// FormulaEngine.refusedNames). The engine numbers the sheets in the record's key order.
		const order = Object.keys(contents)
		const refused = FormulaEngine.refusedNames(
			sheets.map(sheet => sheet.name),
			names,
			index => extents[index]
		)

		// A name reading a whole column or row past what the engine can read: its value is read at every recalculation.
		// Checked before the formulas below: a block past MAX_RANGE_CELLS a name given reads cuts smaller ones short too.
		names.forEach((entry, index) => {
			if (!refused.has(index) && this.nameReadsPast(entry.expression, extents, entry.scope, extentOf)) refused.add(index)
		})

		for (const cell of wholeCells) {
			// The engine is not built yet: the blocks past MAX_RANGE_CELLS are those every formula and name read gave.
			const past =
				cell.spans.some(span => this.cutSpans.has(spanName(span.sheet.name.toUpperCase(), span.first, span.last))) ||
				cell.reads.some(read => wholeReadsPast(read, extentOf))

			// Only what the engine is given reaches: a held formula reads nothing.
			if (!past) reachAll(cell.reads, this.reach)

			settle(cell.sheet, cell.row, cell.col, cell.given, past ? "range" : null)
		}

		// Every formula pairing a block cut short was held above.
		this.newlyCut.length = 0

		for (const cell of missing) this.held?.(cell.sheet, cell.row, cell.col)

		const namedExpressions = names.flatMap((named, index) => {
			const sheet = named.scope === undefined ? undefined : sheets[named.scope]
			const scope = sheet === undefined ? undefined : order.indexOf(sheet.name)

			return refused.has(index) || scope === -1
				? []
				: [{ name: named.name, expression: `=${named.expression}`, ...(scope !== undefined && { scope }) }]
		})

		const valuesOf = new Map(sheets.map(sheet => [sheet.name, sheet.values]))
		const build = (): Generator<void, HyperFormula> =>
			this.buildParts(
				buildSteps(
					order.map(name => ({ name, rows: contents[name] ?? [], values: valuesOf.get(name) })),
					{ ...this.config, licenseKey: LICENSE_KEY },
					namedExpressions
				)
			)

		// The dynamic arrays, each over what the file has it spill over.
		sheets.forEach(sheet => {
			const id = order.indexOf(sheet.name)

			for (const cell of sheet.formulas)
				if (cell.spill !== undefined) this.ownSpill({ sheet: id, row: cell.row, col: cell.col }, cell.spill, cell)
		})

		// A circle's formulas start from the results the file stored (read only once the build meets a circle).
		let stored: Map<string, RawCellContent> | null = null

		this.seeds = address => {
			stored ??= new Map(
				sheets.flatMap((sheet, index) =>
					sheet.formulas.flatMap(cell =>
						cell.fallback === undefined
							? []
							: [[`${String(index)},${String(cell.row)},${String(cell.col)}`, cell.fallback] as const]
					)
				)
			)

			const sheet = this.building === null ? this.sheetIndex(address.sheet) : (this.building[address.sheet] ?? -1)
			const value = stored.get(`${String(sheet)},${String(address.row)},${String(address.col)}`)

			return value === undefined ? undefined : heldInterpreterValue(value)
		}

		// While the first build calculates, the engine's sheet ids are the record's key order.
		this.building = order.map(name => sheets.findIndex(sheet => sheet.name === name))
		this.buildingSheets = sheets

		try {
			this.engine = yield* build()
		} finally {
			this.building = null
			this.buildingSheets = null
		}

		this.sheetReadersKept = this.sheetReaders.size

		for (const sheet of sheets) {
			const id = this.engine.getSheetId(sheet.name)

			if (id === undefined) {
				throw new Error(`spreadsheet: engine has no sheet ${sheet.name}`)
			}

			this.sheetIds.push(id)
		}

		for (let index = 0; index < sheets.length; index++) {
			const id = this.sheetIds[index]
			const rows = sheets[index]?.rows ?? []

			if (id === undefined) continue

			for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
				const row = rows[rowIndex] ?? []

				row.forEach((value, col) => {
					if (typeof value === "string" && CALLS_NOTED.test(value)) this.noteTotal(id, rowIndex, col, value)
				})

				visited += row.length

				if (visited >= READ_PART) {
					visited = 0

					yield
				}
			}
		}

		for (const cell of spannedCells) {
			const id = this.sheetIds[cell.sheet]

			if (id !== undefined) this.noteSpan(id, cell.row, cell.col, cell.formula)
		}

		let pending = sheets.flatMap((sheet, index) => sheet.formulas.flatMap(cell => this.pending(index, cell)))

		// Many formulas the engine fails on (a circle through thousands of cells): built again with them held, which
		// costs less than replacing each one (every cell a held formula read lets go of its dependencies).
		const failing = pending.flatMap(cell => {
			const held = this.failure(cell)

			return held === null ? [] : [{ cell, held }]
		})

		if (failing.length >= REBUILD_FAILING) {
			const circled = failing.flatMap(({ cell }) => (this.circled(cell.address) ? [cell.address] : []))

			for (const { cell, held } of failing) {
				const row = contents[order[cell.address.sheet] ?? ""]?.[cell.address.row]

				if (row !== undefined) row[cell.address.col] = this.holding(held)

				this.heldBy(cell.address)
			}

			this.engine.destroy()
			this.cycled.clear()
			this.sheetReaders.clear()
			this.sheetReadersKept = Infinity
			this.engine = yield* build()
			this.sheetReadersKept = this.sheetReaders.size

			for (const address of circled) this.heldCircle(address)

			const failed = new Set(failing.map(({ cell }) => cell))

			pending = pending.filter(cell => !failed.has(cell))
		}

		this.seeds = null
		yield
		this.settle(pending, new Map())
		yield* this.following(new Map(), true)
		this.snapshotSpills()
		this.spilling = true
	}

	// A dynamic-array formula at `address` (engine sheet id) spilling over `size`: its values the cells' as they stand
	// once the engine has them (snapshotSpills).
	private ownSpill(
		address: SimpleCellAddress,
		size: SpillSize,
		given: Pick<EngineCell, "content"> & {
			readonly [flag in "unsettled" | "emptied" | "fixed"]?: true | undefined
		} & { readonly own?: readonly CellAt[] | undefined }
	): void {
		this.spills.set(changeKey(address), {
			address,
			size,
			values: [],
			next: undefined,
			...(given.unsettled === true && { unsettled: { size: null } }),
			emptied: given.emptied,
			fixed: given.fixed,
			own: given.own,
			...(typeof given.content === "string" && { formula: given.content })
		})
		this.spillsOwned = true
	}

	// Whether the formula of a cell given unsettled (EngineCell.unsettled) gave an array of exactly the size it was given
	// over; from here on it spills as a dynamic array does.
	fillsRange(sheet: number, row: number, col: number): boolean {
		const id = this.sheetIds[sheet]
		const entry = id === undefined ? undefined : this.spills.get(changeKey({ sheet: id, row, col }))
		const size = entry?.unsettled?.size

		if (entry === undefined) return false

		entry.unsettled = undefined

		return size?.rows === entry.size.rows && size.cols === entry.size.cols
	}

	// The formulas fillsRange found to be legacy blocks given as such, as the build gives one: the cells of each keep the
	// results the file stored, and its next calculation reports what differs from them.
	settleBlocks(sheet: number, cells: readonly EngineCell[]): RecalculatedCell[] {
		this.spilling = false

		try {
			return this.set(sheet, cells)
		} finally {
			this.spilling = true
		}
	}

	// The formulas of a sheet that spill, and what each spills over now, by the cells the engine has.
	spillsOf(sheet: number): { readonly row: number; readonly col: number; readonly size: SpillSize }[] {
		const id = this.sheetIds[sheet]

		return [...this.spills.values()].flatMap(({ address, size }) =>
			address.sheet === id ? [{ row: address.row, col: address.col, size }] : []
		)
	}

	// Whether any cell holds a dynamic array, a legacy block or a data table (what EngineCell.spill gives).
	get hasSpills(): boolean {
		return this.spills.size > 0
	}

	// Whether the formula of a cell is held at a stored result instead of calculated (HeldResult).
	heldAt(sheet: number, row: number, col: number): boolean {
		const id = this.sheetIds[sheet]

		return id !== undefined && this.engine.getCellFormula({ sheet: id, row, col })?.startsWith(`=${HELD}(`) === true
	}

	// The cells past `size` the array formula of a cell spills over now that still hold what it spilled there.
	spilledPast(sheet: number, row: number, col: number, size: SpillSize): { row: number; col: number }[] {
		const id = this.sheetIds[sheet]
		const entry = id === undefined ? undefined : this.spills.get(changeKey({ sheet: id, row, col }))
		const cells: { row: number; col: number }[] = []

		if (id === undefined || entry === undefined) return cells

		for (let r = 0; r < entry.size.rows; r++)
			for (let c = r < size.rows ? size.cols : 0; c < entry.size.cols; c++) {
				const value = entry.values[r]?.[c]

				if (value !== undefined && this.holdsSpilled({ sheet: id, row: row + r, col: col + c }, value))
					cells.push({ row: row + r, col: col + c })
			}

		return cells
	}

	// What the array formula at `anchor` of a sheet spilled into a cell last; undefined for nothing.
	private spilledInto(id: number, anchor: CellAt, row: number, col: number): PluginScalar | undefined {
		return this.spills.get(changeKey({ sheet: id, row: anchor.row, col: anchor.col }))?.values[row - anchor.row]?.[col - anchor.col]
	}

	// Whether a cell holds nothing of its own beside the array formula at `anchor`: what that spilled there last, or nothing.
	keepsSpilled(sheet: number, anchor: CellAt, row: number, col: number): boolean {
		const id = this.sheetIds[sheet]

		if (id === undefined) return false

		const held = this.engine.dependencyGraph.getScalarValue({ sheet: id, row, col })
		const value = this.spilledInto(id, anchor, row, col)

		return held === EmptyValue || (value !== undefined && sameValue(value, held))
	}

	// What the array formula at `anchor` spilled into a cell last, for a cell given `content`: null where that is it already,
	// undefined where it spilled nothing there.
	spilledBeside(
		sheet: number,
		anchor: CellAt,
		row: number,
		col: number,
		content: EngineCell["content"]
	): Pick<RecalculatedCell, "value" | "error"> | null | undefined {
		const id = this.sheetIds[sheet]
		const value = id === undefined ? undefined : this.spilledInto(id, anchor, row, col)

		if (value === undefined) return undefined

		const spilled = spilledContent(value)

		if (spilled === content || (typeof spilled === "number" && typeof content === "number" && sameValue(spilled, content))) return null
		if (value instanceof CellError) return { value: errorText(value), error: true }
		if (typeof value === "string") return { value }

		return { value: typeof spilled === "number" ? heldDigits(spilled) : value === true }
	}

	// Whether a cell still holds a value spilled there (a formula or another value is the user's own).
	private holdsSpilled(address: SimpleCellAddress, value: PluginScalar): boolean {
		const graph = this.engine.dependencyGraph
		const vertex = graph.addressMapping.getCell(address)

		return (
			vertex !== undefined &&
			typeof (vertex as { getFormula?: unknown }).getFormula !== "function" &&
			spilledValue(value, graph.getScalarValue(address))
		)
	}

	// The dynamic arrays of a sheet after rows or columns were inserted (count > 0) or deleted (count < 0) at `at`: a
	// formula moves with its cell (one deleted is gone), and what it spills over grows or shrinks where the edit runs
	// through it, its values with it.
	// Returns the cells, where they are after the edit, that a formula deleted with its cell had spilled over: what
	// it spilled there goes with it (orphanedSpills).
	private moveSpills(id: number, axis: SizeAxis, at: number, count: number): Orphan[] {
		const moved: Spill[] = []
		const orphans: Orphan[] = []

		for (const [key, entry] of this.spills) {
			if (entry.address.sheet !== id) continue

			this.spills.delete(key)

			const start = axis === "rows" ? entry.address.row : entry.address.col
			const length = axis === "rows" ? entry.size.rows : entry.size.cols

			if (count < 0 && start >= at && start < at - count) {
				// Past the deleted run, the rest of what it spilled over moves up (or left) by the run.
				for (let offset = at - count - start; offset < length; offset++) {
					const across = axis === "rows" ? entry.size.cols : entry.size.rows

					for (let other = 0; other < across; other++) {
						const value = axis === "rows" ? entry.values[offset]?.[other] : entry.values[other]?.[offset]

						if (value === undefined) continue

						orphans.push({
							address:
								axis === "rows"
									? { sheet: id, row: start + offset + count, col: entry.address.col + other }
									: { sheet: id, row: entry.address.row + other, col: start + offset + count },
							value
						})
					}
				}

				continue
			}

			const shifted = start >= at ? Math.max(at, start + count) : start
			// The part of what it spills over the edit runs through, from its own cell.
			const from = Math.max(at - start, 1)
			const span =
				count > 0
					? at > start && at < start + length
						? count
						: 0
					: Math.max(0, Math.min(start + length, at - count) - Math.max(start + 1, at))
			const next = count > 0 ? length + span : length - span
			// Rows move whole lines (the lines themselves are not copied); columns change each line.
			const values = axis === "rows" ? (entry.values.slice() as PluginScalar[][]) : entry.values.map(line => [...line])

			if (axis === "rows") {
				if (count > 0 && span > 0)
					spliceAll(
						values,
						from,
						0,
						Array.from({ length: span }, () => new Array<PluginScalar>(entry.size.cols).fill(EmptyValue))
					)
				else if (span > 0) values.splice(from, span)
			} else {
				for (const line of values) {
					if (count > 0 && span > 0) spliceAll(line, from, 0, new Array<PluginScalar>(span).fill(EmptyValue))
					else if (span > 0) line.splice(from, span)
				}
			}

			moved.push({
				address: axis === "rows" ? { ...entry.address, row: shifted } : { ...entry.address, col: shifted },
				size: axis === "rows" ? { rows: next, cols: entry.size.cols } : { rows: entry.size.rows, cols: next },
				values,
				next: undefined,
				fixed: entry.fixed
			})
		}

		for (const entry of moved) this.spills.set(changeKey(entry.address), entry)

		return orphans
	}

	// Clears the cells orphans name that still hold what was spilled there (a value of the user's own stays), and
	// adds what that changes to `changes`, the cleared cells as spilled.
	private *orphanedSpills(orphans: readonly Orphan[], changes: Map<string, RecalculatedCell>): Generator<void, void> {
		const cleared = orphans.filter(orphan => this.holdsSpilled(orphan.address, orphan.value))

		if (cleared.length === 0) return

		const written = yield* this.recordingSteps(
			() =>
				this.batched(() => {
					for (const orphan of cleared) this.engine.setCellContents(orphan.address, null)
				}),
			null
		)
		const keys = new Set(cleared.map(orphan => changeKey(orphan.address)))

		for (const [key, cell] of written) changes.set(key, keys.has(key) ? { ...cell, spilled: true } : cell)
	}

	// Whether ownSpill added one since snapshotSpills.
	private spillsOwned = false

	// The values the dynamic arrays spill over, as the engine holds them once every cell written with them is in: what
	// each spilled.
	private snapshotSpills(): void {
		if (!this.spillsOwned) return

		this.spillsOwned = false

		const graph = this.engine.dependencyGraph

		for (const entry of this.spills.values()) {
			if (entry.values.length > 0) continue

			const values: (PluginScalar | undefined)[][] = []

			for (let row = 0; row < entry.size.rows; row++) {
				const line: (PluginScalar | undefined)[] = []

				for (let col = 0; col < entry.size.cols; col++) {
					const at = { sheet: entry.address.sheet, row: entry.address.row + row, col: entry.address.col + col }

					const vertex = graph.addressMapping.getCell(at)

					// A formula written since the engine last calculated has no value yet.
					const computed = (vertex as { isComputed?: () => boolean } | undefined)?.isComputed?.() !== false

					line.push(vertex === undefined || !computed ? EmptyValue : graph.getScalarValue(at))
				}

				values.push(line)
			}

			for (const { row, col } of entry.own ?? []) {
				const line = values[row - entry.address.row]
				const at = col - entry.address.col

				if (line !== undefined && at < line.length) line[at] = undefined
			}

			entry.own = undefined
			entry.values = values
		}
	}

	// What an array whose cell was written over spilled, without the cells written while evaluation was held with it, in
	// whatever part: what they hold is their own.
	private keepWritten(written: ReadonlySet<string>): void {
		for (const entry of this.spills.values()) {
			if (entry.next?.removed !== true) continue

			const { sheet, row, col } = entry.address

			entry.values = entry.values.map((line, r) =>
				line.map((value, c) => (written.has(changeKey({ sheet, row: row + r, col: col + c })) ? undefined : value))
			)
		}
	}

	// The names the engine cannot give a defined name, by index (it reads CustomCost1 or R2D2 as a reference, which
	// Excel does not): such a name is given to it under an alias.
	static unnamable(names: readonly string[]): Set<number> {
		const unnamable = new Set<number>()

		if (names.length === 0) return unnamable

		const engine = HyperFormula.buildEmpty({ licenseKey: LICENSE_KEY })

		try {
			names.forEach((name, index) => {
				if (!engine.isItPossibleToAddNamedExpression(name, "=1")) unnamable.add(index)
			})
		} finally {
			engine.destroy()
		}

		return unnamable
	}

	// The defined names the engine cannot take, by index: syntax it has no reading for (it would take some as
	// names whose value is a parse error), or a block past what it can read (readsPastRangeCells, as far as `extentOf`
	// tells each sheet's cells reach). `sheets` are the grid's worksheet names, which a name's scope indexes.
	static refusedNames(
		sheets: readonly string[],
		names: readonly EngineName[],
		extentOf?: (sheet: number) => Extent | undefined
	): Set<number> {
		const refused = new Set<number>()

		if (names.length === 0) return refused

		const contents = Object.create(null) as Record<string, RawCellContent[][]>

		for (const name of sheets) contents[name] = []

		const engine = HyperFormula.buildFromSheets(contents, { licenseKey: LICENSE_KEY, maxRows: MAX_ROWS, maxColumns: MAX_COLUMNS })

		try {
			names.forEach((named, index) => {
				const sheet = named.scope === undefined ? undefined : sheets[named.scope]
				const scope = sheet === undefined ? undefined : engine.getSheetId(sheet)

				const expression = `=${named.expression}`

				if (
					readsPastRangeCells(named.expression, sheets, named.scope, extentOf) ||
					!engine.validateFormula(expression) ||
					!engine.isItPossibleToAddNamedExpression(named.name, expression, scope)
				)
					refused.add(index)
			})
		} finally {
			engine.destroy()
		}

		return refused
	}

	// Runs work that may calculate: the held-result functions answer from this engine meanwhile.
	// `continued`: a part of the run before it (a build's step), not another.
	private run<T>(work: () => T, continued = false): T {
		const previous = running

		running = this.answer

		if (this.depth++ === 0 && !continued) {
			this.runs++
			this.draws?.restart()
		}

		try {
			return withCircles(this.circles, () =>
				withSpill(this.spillHost, () =>
					withIndirect(this.indirect, () =>
						withWholeRanges(this.whole, () =>
							withPivots(this.pivotLookup, () =>
								withExternalAreas(this.external, () =>
									withDraws(this.loose ? null : this.draws, () =>
										withDisplayedPrecision(this.loose ? null : this.displayed, () =>
											this.rows === undefined ? work() : withRowState(this.rowState, work)
										)
									)
								)
							)
						)
					)
				)
			)
		} finally {
			running = previous
			this.depth--
		}
	}

	// A formula written to no cell calculated (calculateFormula, which evaluates it at the sheet's A1): what its INDIRECT
	// reads is not recorded as that cell's, which may hold an INDIRECT of its own.
	private unwritten<T>(work: () => T): T {
		const previous = this.loose

		this.loose = true

		try {
			return this.run(work)
		} finally {
			this.loose = previous
		}
	}

	// After a calculation that changed `changes`: INDIRECT and spill references calculated again where a cell they read
	// changed (every one of them with `all`), and what dynamic arrays spilled written beside them, round by round with
	// what that changes in turn, all added to `changes`. An INDIRECT the run calculated read a changed value cell after
	// it was written; a formula cell the run calculated may have come after it.
	private followDynamic(changes: Map<string, RecalculatedCell>, all = false): void {
		drain(this.following(changes, all))
	}

	// followDynamic in steps: a large spill is written and read back a part at a time. A dynamic array or data table
	// the changes leave giving what the engine cannot tell Excel's for is held at what it gave last, as a build holds
	// it, and what that recalculates followed too.
	private *following(changes: Map<string, RecalculatedCell>, all = false): Generator<void, void> {
		this.draws = new Draws()

		try {
			yield* this.followingAll(changes, all)
		} finally {
			this.draws = null
		}
	}

	private *followingAll(changes: Map<string, RecalculatedCell>, all: boolean): Generator<void, void> {
		yield* this.followingRounds(changes, all)

		const restored = this.restoringUnmodeled()

		if (restored.size > 0) {
			yield* this.followingRounds(restored)

			for (const [key, cell] of restored) changes.set(key, cell)
		}

		const held = yield* this.holdingUnmodeled(changes)

		if (held.size === 0) return

		yield* this.followingRounds(held)

		for (const [key, cell] of held) changes.set(key, cell)
	}

	// The formulas held for giving UNMODELED whose held result was recalculated since (what they read changed), given
	// back to the engine to be tried again; what that recalculated, returned. holdingUnmodeled holds again those that
	// still give it and lets the others go.
	private restoringUnmodeled(): Map<string, RecalculatedCell> {
		const restored = new Map<string, RecalculatedCell>()

		if (this.building !== null || this.unmodeled.size === 0) return restored

		const due: { readonly id: number; readonly address: SimpleCellAddress; readonly formula: string }[] = []

		for (const [id, hold] of this.unmodeled) {
			if (!hold.due) continue

			hold.due = false

			const formula = this.heldFormula(id, hold.address)

			// Written over since: nothing of it is left to try.
			if (formula === null) {
				this.unmodeled.delete(id)

				continue
			}

			due.push({ id, address: hold.address, formula })
		}

		if (due.length === 0) return restored

		for (const { id } of due) this.unmodeled.delete(id)

		this.collect(
			this.run(() =>
				this.batched(() => {
					for (const { address, formula } of due) this.engine.setCellContents(address, formula)
				})
			),
			restored
		)

		for (const { id, address } of due) {
			const key = changeKey(address)

			this.retried.set(key, id)

			if (restored.has(key)) continue

			// Giving what it was held at: reported all the same, as no longer held.
			const sheet = this.sheetIndex(address.sheet)
			const value: unknown = this.cellValue(this.engine, address)

			if (sheet >= 0)
				restored.set(key, {
					sheet,
					row: address.row,
					col: address.col,
					value: exported(value),
					...this.errorOf(value, address, at => this.sheetIds.indexOf(at))
				})
		}

		return restored
	}

	// The formula the held result `id` at `address` was given beside it, as the engine reads it; null where the cell
	// holds something else now.
	private heldFormula(id: number, address: SimpleCellAddress): string | null {
		const formula = this.engine.getCellFormula(address)
		const prefix = `=${HELD}(${String(id)},`

		return formula?.startsWith(prefix) === true && formula.endsWith(")") ? this.readable(`=${formula.slice(prefix.length, -1)}`) : null
	}

	// Whether a spilling cell whose formula the engine wrote back as `before` was given the same one again (`content`, now
	// written back as `written`): a held one is told by the formula beside its result, or, where it holds its result alone
	// (held as the engine was built), by what it was given.
	private sameSpill(spill: Spill, before: string | undefined, written: string | undefined, content: string): boolean {
		return before !== undefined && HELD_ALONE.test(before)
			? spill.formula === content
			: before?.replace(HELD_FORMULA, "=$1") === written
	}

	// A formula as the engine writes it back, in text it reads again: it writes sheet names that need quotes bare.
	private readable(formula: string): string {
		return this.sheetIds.some(id => sheetNameNeedsQuotes(this.engine.getSheetName(id) ?? ""))
			? `=${quoteSheetNames(formula.slice(1))}`
			: formula
	}

	// The spilling formulas among `changes` that give UNMODELED for themselves, held at the values they last gave (the
	// cells they spilled over keep theirs), their formula kept beside to be tried again once what it reads changes, and
	// reported stale; what holding them recalculated, returned. Those tried again (restoringUnmodeled) that no longer
	// give it are let go: the caller told, and each reported as it is now.
	private *holdingUnmodeled(changes: Map<string, RecalculatedCell>): Generator<void, Map<string, RecalculatedCell>> {
		const recalculated = new Map<string, RecalculatedCell>()

		try {
			yield* this.holdingUnmodeledCells(changes, recalculated)
		} finally {
			for (const [key, id] of this.retried) {
				if (this.unmodeled.has(id)) continue

				this.heldValues[id] = 0

				const cell = changes.get(key)

				if (cell !== undefined) this.held?.(cell.sheet, cell.row, cell.col, false)
			}

			this.retried.clear()
		}

		return recalculated
	}

	private *holdingUnmodeledCells(
		changes: Map<string, RecalculatedCell>,
		recalculated: Map<string, RecalculatedCell>
	): Generator<void, void> {
		if (this.building !== null || !this.spilling || this.spills.size === 0) return

		const holds: {
			readonly key: string
			readonly address: SimpleCellAddress
			readonly value: RawCellContent
			readonly formula: string | undefined
			readonly id: number
			readonly size: SpillSize
		}[] = []
		let checked = 0

		for (const [key, cell] of changes) {
			if (++checked % READ_PART === 0) yield

			if (cell.spilled === true) continue

			const spill = this.spills.get(key)
			const last = spill?.values[0]?.[0]

			// One never given a value (typed just now) shows the engine failing on it.
			if (spill === undefined || last === undefined || last === EmptyValue) continue

			const value = this.cellValue(this.engine, spill.address)

			if (
				value instanceof DetailedCellError &&
				value.type === ErrorType.ERROR &&
				value.message === UNMODELED &&
				value.address === this.engine.simpleCellAddressToString(spill.address, -1)
			) {
				const formula = this.engine.getCellFormula(spill.address)

				holds.push({
					key,
					address: spill.address,
					value: spilledContent(last),
					formula: formula === undefined ? undefined : this.readable(formula),
					id: this.retried.get(key) ?? this.heldValues.length,
					size: spill.size
				})

				if (!this.retried.has(key)) this.heldValues.push(0)
			}
		}

		if (holds.length === 0) return

		// Held cells written over since: let go, so what is kept stays as many as are held.
		for (const [id, hold] of this.unmodeled) if (this.heldFormula(id, hold.address) === null) this.unmodeled.delete(id)

		this.collect(
			this.run(() =>
				this.batched(() => {
					for (const hold of holds) {
						this.heldValues[hold.id] = heldInterpreterValue(hold.value)
						this.engine.setCellContents(
							hold.address,
							hold.formula === undefined
								? `=${HELD}(${String(hold.id)})`
								: `=${HELD}(${String(hold.id)},${hold.formula.slice(1)})`
						)
					}
				})
			),
			recalculated
		)

		for (const hold of holds) {
			const sheet = this.sheetIndex(hold.address.sheet)
			const value: unknown = this.cellValue(this.engine, hold.address)

			// Tried again once what the formula reads changes (its held result recalculated), not for holding it now.
			if (hold.formula !== undefined) this.unmodeled.set(hold.id, { address: hold.address, due: false })

			// Its span (a 3-D reference) stays noted: moved rows or columns give it again, to be held again if need be.
			if (sheet >= 0) this.held?.(sheet, hold.address.row, hold.address.col)

			if (sheet < 0) continue

			const cell: RecalculatedCell = {
				sheet,
				row: hold.address.row,
				col: hold.address.col,
				value: exported(value),
				...this.errorOf(value, hold.address, id => this.sheetIds.indexOf(id)),
				stale: true,
				// What it spills over still: given the formula it has, it is given its own cell alone.
				spill: hold.size
			}

			recalculated.set(hold.key, cell)
			changes.set(hold.key, cell)
		}
	}

	private *followingRounds(changes: Map<string, RecalculatedCell>, all = false): Generator<void, void> {
		let round: ReadonlyMap<string, RecalculatedCell> = changes
		let every = all || this.sheetsChanged

		this.sheetsChanged = false

		// The arrays and INDIRECTs an earlier round changed, told apart for the last two of INDIRECT_ROUNDS and on, and how
		// many rounds it stands for before a later one takes its place, twice as long each time.
		let before: ReadonlySet<string> | null = null
		let stands = 1
		let stood = 0

		for (let count = 0; count < Math.min(MAX_ROUNDS, INDIRECT_ROUNDS + this.spills.size); count++) {
			const next = new Map<string, RecalculatedCell>()
			const changed: Set<string> | null = count + 2 < INDIRECT_ROUNDS ? null : new Set()

			yield* this.followRound(round, every, next, changed)
			every = false
			yield* this.writeSpills(next, changed)

			if (next.size === 0) return

			let moved = 0

			for (const [key, cell] of next) {
				if (++moved % READ_PART === 0) yield

				changes.set(key, cell)
			}

			// What reads an array changes a round after it, so a change moves on from one to the next each round and leaves
			// those it reached first. The same ones changed again are those that never settle (arrays reading one another in a
			// circle, which may take turns); none changed, and all have settled, those calculated every round (TODAY, RAND) too.
			if (changed !== null) {
				if (changed.size === 0 || (before !== null && sameKeys(before, changed))) return

				if (before === null || ++stood === stands) {
					before = changed
					stands *= 2
					stood = 0
				}
			}

			round = next
		}
	}

	// Calculates again the INDIRECTs that read a changed cell, those it gives another value added to `changed`.
	private *followRound(
		round: ReadonlyMap<string, RecalculatedCell>,
		every: boolean,
		next: Map<string, RecalculatedCell>,
		changed: Set<string> | null
	): Generator<void, void> {
		if (this.indirectReads.size === 0) return

		const run = this.runs
		const due: SimpleCellAddress[] = []
		let reads = 0

		for (const entry of this.indirectReads.values()) reads += entry.reads.length

		const all = every || round.size * reads > INDIRECT_MATCHES

		const graph = this.engine.dependencyGraph

		for (const [key, entry] of this.indirectReads) {
			const vertex = graph.addressMapping.getCell(entry.address)

			// Written over or moved: what is there now records its own reads when it calculates.
			if (vertex === undefined || (entry.vertex !== null && vertex !== entry.vertex)) {
				this.indirectReads.delete(key)

				continue
			}

			entry.vertex = vertex

			if (all || (yield* this.readsChanged(key, entry, round, entry.run === run))) due.push(entry.address)
		}

		if (due.length === 0) return

		const was = changed === null ? [] : due.map(address => graph.getScalarValue(address))

		yield* this.calculatingAgain(due, next)

		if (changed === null) return

		// Of an array formula more than the first value may differ.
		for (const [index, address] of due.entries())
			if (this.engine.isCellPartOfArray(address) || !spilledValue(was[index] ?? EmptyValue, graph.getScalarValue(address)))
				changed.add(changeKey(address))
	}

	// Writes what the dynamic arrays calculated since spilled: their values over the cells beside and below them, the
	// cells they no longer reach cleared (a cell of the user's own among them is kept: it is what blocks one). Reported in
	// `next` as spilled, and each formula's cell with what it spills over now. While the engine is built, nothing: it
	// holds the file's values, which the formula's next calculation writes over where they differ.
	// The cells are visited, written and read back a part at a time. Of arrays calculated together in each other's way
	// one is written, the others calculated again once it is (spillConflicts), for the next round to write.
	// The arrays that give or spill over something else than they did, and those that wait, are added to `changed`.
	private *writeSpills(next: Map<string, RecalculatedCell>, changed: Set<string> | null): Generator<void, void> {
		const fresh: Spill[] = []

		for (const entry of this.spills.values()) if (entry.next !== undefined) fresh.push(entry)

		if (fresh.length === 0) return

		if (this.building !== null || !this.spilling) {
			for (const entry of fresh) entry.next = undefined

			return
		}

		const waiting = spillConflicts(fresh)
		const pending = waiting.size === 0 ? fresh : fresh.filter(entry => !waiting.has(entry))

		for (const [entry, taken] of waiting) {
			const { address } = entry

			changed?.add(changeKey(address))
			entry.next = undefined
			// What it spilled where another's values go now is not its any more: in its way, and not its to clear.
			entry.values = entry.values.map((line, row) =>
				line.map((value, col) =>
					taken.some(
						range =>
							address.row + row >= range.startRow &&
							address.row + row <= range.endRow &&
							address.col + col >= range.startCol &&
							address.col + col <= range.endCol
					)
						? undefined
						: value
				)
			)
		}

		for (const entry of fresh) entry.emptied = undefined

		const graph = this.engine.dependencyGraph
		const writes: { address: SimpleCellAddress; content: RawCellContent }[] = []
		const outputs = new Set<string>()
		const blocked = new Set<Spill>()
		const removed: SimpleCellAddress[] = []
		const covered = spillCover(pending)
		let visited = 0

		for (const entry of pending) {
			const calculated = entry.next

			if (calculated === undefined) continue

			entry.next = undefined

			const { address } = entry
			const displayed = this.displayed
			// Under precision as displayed each value as the cell it spills into shows it.
			const values =
				displayed === null || calculated.blocked
					? calculated.values
					: calculated.values.map((line, row) =>
							line.map((value, col) => displayedScalar(displayed, address.sheet, address.row + row, address.col + col, value))
						)
			const height = calculated.blocked ? 1 : values.length
			const width = calculated.blocked ? 1 : (values[0]?.length ?? 1)
			const own = calculated.blocked ? spillError() : values[0]?.[0]
			const last = entry.values[0]?.[0]
			const settled = writes.length

			for (let row = 0; row < Math.max(height, entry.size.rows); row++) {
				for (let col = 0; col < Math.max(width, entry.size.cols); col++) {
					if (row === 0 && col === 0) continue
					if (++visited % READ_PART === 0) yield

					const at = { sheet: address.sheet, row: address.row + row, col: address.col + col }
					const inside = row < height && col < width
					const vertex = graph.addressMapping.getCell(at)
					const held = vertex === undefined ? EmptyValue : graph.getScalarValue(at)

					if (inside) {
						const value = values[row]?.[col] ?? 0

						if (vertex === undefined || !spilledValue(value, held)) writes.push({ address: at, content: spilledContent(value) })
					} else if (row < entry.size.rows && col < entry.size.cols && vertex !== undefined && held !== EmptyValue) {
						// A cell it spilled over, unless the user's own (a formula, or a value other than the one spilled).
						// A formula is reported as its own result, whether it read what is cleared or not.
						if (typeof (vertex as { getFormula?: unknown }).getFormula === "function") continue

						const last = entry.values[row]?.[col]

						// One another array spills over now (this one moved there, say) is that array's, the same value or not.
						if (last !== undefined && spilledValue(last, held) && !covered(at)) writes.push({ address: at, content: null })
					} else continue

					outputs.add(changeKey(at))
				}
			}

			if (
				changed !== null &&
				(writes.length > settled ||
					height !== entry.size.rows ||
					width !== entry.size.cols ||
					own === undefined ||
					last === undefined ||
					!spilledValue(own, last))
			)
				changed.add(changeKey(address))

			if (calculated.blocked) blocked.add(entry)

			entry.size = { rows: height, cols: width }
			entry.values = calculated.blocked ? [[spillError()]] : (values as PluginScalar[][])

			if (calculated.removed === true) {
				this.spills.delete(changeKey(address))
				removed.push(address)
			}
		}

		const written = new Map<string, RecalculatedCell>()

		if (writes.length > 0) {
			// As batched, in parts: nothing else reaches the engine between them (a session answers nothing else until
			// an edit is done).
			// A part at a time, each evaluated: the engine's evaluation walks every cell written, too long a task at once
			// for a large spill. What reads the spill may calculate once per part; its last calculation is the one kept.
			for (let start = 0; start < writes.length; start += SPILL_PART) {
				if (start > 0) yield

				yield* this.collecting(
					this.run(() =>
						this.batched(() => {
							for (let i = start; i < Math.min(writes.length, start + SPILL_PART); i++) {
								const write = writes[i] as { address: SimpleCellAddress; content: RawCellContent }

								this.engine.setCellContents(write.address, write.content)
							}
							// Moved: where whole columns and rows end is found again before each part calculates, as the part may
							// reach past their cells or leave them.
						}, true)
					),
					written
				)
			}
		}

		let reported = 0

		for (const [key, cell] of written) {
			if (++reported % READ_PART === 0) yield

			next.set(key, outputs.has(key) ? { ...cell, spilled: true } : cell)
		}

		for (const entry of pending) {
			const key = changeKey(entry.address)
			const sheet = this.sheetIndex(entry.address.sheet)
			const known = next.get(key)

			if (sheet < 0 || this.spills.get(key) !== entry) continue

			next.set(key, {
				...(known ?? {
					sheet,
					row: entry.address.row,
					col: entry.address.col,
					...this.result(sheet, entry.address.row, entry.address.col)
				}),
				spill: entry.size
			})

			// What it spilled is no change it read. A blocked one spilled nothing: what another left just now may have been in
			// its way.
			const reads = blocked.has(entry) ? undefined : this.indirectReads.get(key)

			if (reads !== undefined) reads.run = this.runs
		}

		if (waiting.size > 0)
			yield* this.calculatingAgain(
				[...waiting.keys()].map(({ address }) => address),
				next
			)

		// What read a formula gone from its cell as an array (A1#) calculated while it was one still.
		if (removed.length > 0) yield* this.calculatingAgain(this.readersOf(removed), next)
	}

	// The cells whose INDIRECTs and spill references read one of `cells`, or all of them where matching them costs more.
	private readersOf(cells: readonly SimpleCellAddress[]): SimpleCellAddress[] {
		const entries = [...this.indirectReads.values()]
		const all = entries.reduce((count, { reads }) => count + reads.length, 0) * cells.length > INDIRECT_MATCHES

		return entries
			.filter(
				({ reads }) =>
					all ||
					reads.some(read =>
						cells.some(
							({ sheet, row, col }) =>
								sheet === read.sheet &&
								row >= read.startRow &&
								row <= read.endRow &&
								col >= read.startCol &&
								col <= read.endCol
						)
					)
			)
			.map(({ address }) => address)
	}

	// The formulas of `cells` calculated again with what reads them, what that changes added to `next`.
	private *calculatingAgain(cells: readonly SimpleCellAddress[], next: Map<string, RecalculatedCell>): Generator<void, void> {
		yield* this.collecting(
			this.run(() =>
				this.batched(() => {
					const graph = this.engine.dependencyGraph

					for (const address of cells) {
						const vertex = graph.addressMapping.getCell(address)

						if (vertex !== undefined) graph.graph.markNodeAsDirty(vertex)
					}
				})
			),
			next
		)
	}

	// Whether a cell an INDIRECT read is among `changes` (its own cell aside): a formula cell, or any cell when the run
	// that made the changes did not calculate the INDIRECT (`calculated` false).
	private *readsChanged(
		key: string,
		entry: { readonly reads: readonly IndirectRead[] },
		changes: ReadonlyMap<string, RecalculatedCell>,
		calculated: boolean
	): Generator<void, boolean> {
		let visited = 0

		for (const [changed, cell] of changes) {
			if (++visited % READ_PART === 0) yield
			if (changed === key) continue

			const sheet = this.sheetIds[cell.sheet]

			if (sheet === undefined) continue

			for (const read of entry.reads) {
				if (
					read.sheet === sheet &&
					cell.row >= read.startRow &&
					cell.row <= read.endRow &&
					cell.col >= read.startCol &&
					cell.col <= read.endCol &&
					(!calculated || this.engine.doesCellHaveFormula({ sheet, row: cell.row, col: cell.col }))
				)
					return true
			}
		}

		return false
	}

	private readonly pivotLookup: PivotLookup = (from, sheet, row, col) =>
		this.callsPivot(from)
			? this.pivots?.(this.building === null ? this.sheetIndex(sheet) : (this.building[sheet] ?? -1), row, col)
			: undefined

	// Whether the formula at `from` calls GETPIVOTDATA itself (noted, so calculated again when the tables change): not
	// a defined name's, nor one reaching it through a name.
	private callsPivot(from: SimpleCellAddress): boolean {
		const key = cellKey(from.row, from.col)

		if (this.building === null) return this.pivotCells.get(from.sheet)?.has(key) === true

		const grid = this.building[from.sheet] ?? -1

		// A build of the engine again: the registry under the old engine's ids.
		if (this.buildingSheets === null) return this.pivotCells.get(this.sheetIds[grid] ?? -1)?.has(key) === true

		const value = this.buildingSheets[grid]?.rows[from.row]?.[from.col]

		return typeof value === "string" && CALLS_PIVOT.test(value)
	}

	private readonly rowState = (sheet: number, row: number): number =>
		this.rows?.(this.building === null ? this.sheetIndex(sheet) : (this.building[sheet] ?? -1), row) ?? 0

	// Keeps the registry of SUBTOTAL, AGGREGATE and GETPIVOTDATA cells in step with what a cell is given.
	private noteTotal(id: number, row: number, col: number, content: unknown): void {
		const key = cellKey(row, col)

		if (typeof content === "string" && CALLS_NOTED.test(content)) {
			let cells = this.totals.get(id)

			if (cells === undefined) {
				cells = new Set()
				this.totals.set(id, cells)
			}

			cells.add(key)
		} else this.totals.get(id)?.delete(key)

		if (typeof content === "string" && CALLS_PIVOT.test(content)) {
			let cells = this.pivotCells.get(id)

			if (cells === undefined) {
				cells = new Set()
				this.pivotCells.set(id, cells)
			}

			cells.add(key)
		} else this.pivotCells.get(id)?.delete(key)
	}

	// The registry after rows or columns are inserted (count > 0) or deleted (count < 0) at `at` of one sheet.
	private moveTotals(id: number, axis: SizeAxis, at: number, count: number): void {
		FormulaEngine.moveKeys(this.totals, id, axis, at, count)
		FormulaEngine.moveKeys(this.pivotCells, id, axis, at, count)
	}

	private static moveKeys(registry: Map<number, Set<number>>, id: number, axis: SizeAxis, at: number, count: number): void {
		const cells = registry.get(id)

		if (cells === undefined || cells.size === 0) return

		const moved = new Set<number>()

		for (const key of cells) {
			const row = cellKeyRow(key)
			const col = cellKeyCol(key)
			const index = axis === "rows" ? row : col

			if (count < 0 && index >= at && index < at - count) continue

			const next = index >= at ? index + count : index

			moved.add(axis === "rows" ? cellKey(next, col) : cellKey(row, next))
		}

		registry.set(id, moved)
	}

	// Keeps the registry of cells with 3-D references in step with what a cell is given: the formula as written, null
	// for anything else.
	private noteSpan(id: number, row: number, col: number, formula: string | null): void {
		if (formula === null) {
			this.spans.get(id)?.delete(cellKey(row, col))

			return
		}

		let cells = this.spans.get(id)

		if (cells === undefined) {
			cells = new Map()
			this.spans.set(id, cells)
		}

		cells.set(cellKey(row, col), formula)
	}

	// After rows or columns of sheet `id` moved in the engine: each formula with a 3-D reference, or an OFFSET the engine
	// resolved, moved as the file's is (shiftFormula), and given again where a span of it takes in that sheet, whose part of
	// it the engine moved alone, or where the OFFSET gives other cells now.
	// Run with evaluation suspended.
	private respan(id: number, edit: AxisEdit): void {
		if (this.spans.size === 0) return

		const target = this.engine.getSheetName(id) ?? ""
		const edited = this.sheetNames.findIndex(name => sameSheet(name, target))
		const given: { address: SimpleCellAddress; formula: string; offsets: boolean }[] = []

		for (const [owner, cells] of this.spans) {
			if (cells.size === 0) continue

			const own = this.engine.getSheetName(owner) ?? ""
			const next = new Map<number, string>()

			for (const [key, formula] of cells) {
				// Names no sheet: nothing of the one moved.
				if (owner !== id && !formula.includes("!")) {
					next.set(key, formula)

					continue
				}

				let row = cellKeyRow(key)
				let col = cellKeyCol(key)

				if (owner === id) {
					const index = edit.axis === "rows" ? row : col

					if (edit.type === "delete" && index >= edit.at && index < edit.at + edit.count) continue

					const moved = index < edit.at ? index : edit.type === "insert" ? index + edit.count : index - edit.count

					if (edit.axis === "rows") row = moved
					else col = moved
				}

				const shifted = shiftFormula(formula.slice(1), own, target, edit).formula
				const offsets = repositionedOffsets(formula.slice(1), shifted, own, target, edit)
				const text = `=${offsets ?? shifted}`

				next.set(cellKey(row, col), text)

				const colon = text.indexOf(":")
				const spansEdited =
					colon >= 0 &&
					text.includes("!", colon) &&
					formulaInputs(text.slice(1)).refs.some(ref => {
						if (ref.lastSheet === null || ref.sheet === null) return false

						const first = this.sheetNames.findIndex(name => sameSheet(name, ref.sheet ?? ""))
						const last = this.sheetNames.findIndex(name => sameSheet(name, ref.lastSheet ?? ""))

						return first >= 0 && last >= 0 && edited >= Math.min(first, last) && edited <= Math.max(first, last)
					})

				if (spansEdited || offsets !== null)
					given.push({ address: { sheet: owner, row, col }, formula: text, offsets: offsets !== null })
			}

			this.spans.set(owner, next)
		}

		for (const { address, formula, offsets } of given) {
			const content = spanned(formula, this.sheetNames)

			// Spelled out when written, so again now; one that no longer is (it cannot be) keeps what the engine moved.
			if (content !== formula || offsets) this.engine.setCellContents(address, content)
			if (!givenAgain(formula, content)) this.noteSpan(address.sheet, address.row, address.col, null)
		}
	}

	// The defined names' text after rows or columns of sheet `id` move (shiftFormula), as the engine moves its own: what
	// INDIRECT reads of a name. A deletion is recorded with the names it cuts (#REF!) as they were, for the insert undoing
	// it (`undoes`, told by the caller: an insert of the same rows may be a new edit, after which the name stays #REF! as
	// in the workbook), which returns them to be given to the engine again once the rows are back (restoreNames). A
	// deletion undoing an insert (`undoes`) is not recorded: it is no deletion an undo takes back. `cut` is the record an
	// undoing insert took (takeCut). Returned too: the names with an OFFSET that gives other cells now (repositionedOffsets).
	private shiftNames(sheet: number, edit: AxisEdit, undoes = false, cut?: CutNames): EngineName[] {
		const target = this.sheetNames[sheet] ?? ""
		const restored: EngineName[] = []
		const cutNow = new Map<string, CutName>()

		for (const [key, named] of this.definedNames) {
			const entry = cut?.names.get(key)

			if (entry !== undefined && entry.after === named.expression) {
				this.definedNames.set(key, entry.before)
				restored.push(entry.before)

				continue
			}

			// A workbook name's references name their sheet: none is its own.
			const own = named.scope === undefined ? "" : (this.sheetNames[named.scope] ?? "")
			const shifted = shiftFormula(named.expression, own, target, edit)
			const offsets = repositionedOffsets(named.expression, shifted.formula, own, target, edit)

			if (offsets !== null) restored.push({ ...named, expression: offsets })
			if (shifted.formula === named.expression) continue
			if (shifted.cut) cutNow.set(key, { before: named, after: shifted.formula })

			this.definedNames.set(key, { ...named, expression: shifted.formula })
		}

		if (edit.type === "delete" && !undoes) {
			this.cutNames.push({ sheet, edit, names: cutNow })

			if (this.cutNames.length > MAX_CUT_RECORDS) this.cutNames.shift()
		}

		return restored
	}

	// The latest deletion of these rows or columns, the one the insert undoes (whatever it cut, none included), taken with
	// any recorded after it (their undo, last first, has run or never will).
	private takeCut(sheet: number, edit: AxisEdit): CutNames | undefined {
		for (let index = this.cutNames.length - 1; index >= 0; index--) {
			const cut = this.cutNames[index]

			if (
				cut !== undefined &&
				cut.sheet === sheet &&
				cut.edit.axis === edit.axis &&
				cut.edit.at === edit.at &&
				cut.edit.count === edit.count
			) {
				this.cutNames.length = index

				return cut
			}
		}

		return undefined
	}

	// The names an undone deletion had cut (the engine's own stay #REF! with the rows back), or whose OFFSET gives other
	// cells now, given to the engine again, and every INDIRECT calculated again, which read nothing of a cut name. Run with
	// evaluation suspended, after the move.
	private restoreNames(names: readonly EngineName[]): void {
		if (names.length === 0) return

		const extents = this.sheetExtents()

		for (const named of names) {
			const scope = named.scope === undefined ? undefined : this.sheetIds[named.scope]
			// What it had lost before stands with its sheet (S!#REF!), which the engine does not read.
			const expression = `=${deadReferences(named.expression)}`

			const blocks: [sheet: string, cols: number, spans: readonly RowSpan[]][] = []

			// Left cut where its whole columns or rows would read past what the engine can read now.
			if (
				this.nameReadsPast(
					named.expression,
					extents,
					named.scope,
					extent => this.extentOf(extent),
					(sheet, cols, spans) => {
						blocks.push([sheet, cols, spans])
					}
				) ||
				!this.engine.isItPossibleToChangeNamedExpression(named.name, expression, scope)
			)
				continue

			this.engine.changeNamedExpression(named.name, expression, scope)

			for (const [sheet, cols, spans] of blocks) this.block(sheet, cols, spans)
		}

		this.holdPairsCut()
		this.sheetsChanged = true
	}

	// Rows were hidden or shown (by hand or by a filter): every SUBTOTAL and AGGREGATE is calculated again, and what
	// changed reported as `set` reports it.
	rowsChanged(): RecalculatedCell[] {
		return this.notedAgain(CALLS_TOTAL)
	}

	// The pivot tables changed (laid out, refreshed, or that undone): every GETPIVOTDATA is calculated again, and what
	// changed reported as `set` reports it.
	pivotsChanged(): RecalculatedCell[] {
		return this.notedAgain(CALLS_PIVOT)
	}

	// Calculate Now: the volatile functions (RAND, NOW, OFFSET, …) calculated again, as the engine does at every edit,
	// and what that changes reported as `set` reports it.
	recalculateVolatile(): RecalculatedCell[] {
		return [...this.recording(() => this.batched(() => undefined), null).values()]
	}

	// The noted cells whose formula `calls` matches calculated again.
	private notedAgain(calls: RegExp): RecalculatedCell[] {
		const cells: SimpleCellAddress[] = []

		for (const [sheet, keys] of this.totals) {
			for (const key of keys) {
				const address = { sheet, row: cellKeyRow(key), col: cellKeyCol(key) }
				const formula = this.engine.getCellFormula(address)

				if (formula === undefined || !CALLS_NOTED.test(formula)) {
					keys.delete(key)
					this.pivotCells.get(sheet)?.delete(key)
				} else if (calls.test(formula)) cells.push(address)
			}
		}

		return this.calculatedAgain(cells)
	}

	// The tables changed (resized, moved, made or removed): each INDIRECT that asked for one is calculated again, found or
	// not, and what changed reported as `set` reports it.
	tablesChanged(): RecalculatedCell[] {
		return this.calculatedAgain([...this.indirectReads.values()].flatMap(({ address, table }) => (table === true ? [address] : [])))
	}

	// The formulas of `cells` calculated again with what reads them, each of them reported. Marked dirty, not given its
	// formula again: the engine's text of it is not one it reads back (a sheet named 2024 is left unquoted, rebuildWith).
	private calculatedAgain(cells: readonly SimpleCellAddress[]): RecalculatedCell[] {
		if (cells.length === 0) return []

		const changes = this.recording(
			() =>
				this.batched(() => {
					const graph = this.engine.dependencyGraph

					for (const address of cells) {
						const vertex = graph.addressMapping.getCell(address)

						if (vertex !== undefined) graph.graph.markNodeAsDirty(vertex)
					}
				}),
			null
		)

		// Every one is reported, an unchanged one too: what the workbook stored for it may be from before the engine's
		// last calculation of it.
		for (const address of cells) {
			const key = changeKey(address)
			const sheet = this.sheetIndex(address.sheet)

			if (sheet >= 0 && !changes.has(key))
				changes.set(key, { sheet, row: address.row, col: address.col, ...this.result(sheet, address.row, address.col) })
		}

		return [...changes.values()]
	}

	// What a sheet's dynamic arrays may spill over changed (cells merged or unmerged, a table): each is calculated
	// again, and what that changes returned. `sheet`: grid sheet index.
	spillsChanged(sheet: number): RecalculatedCell[] {
		const id = this.sheetIds[sheet]
		const anchors = [...this.spills.values()].filter(entry => entry.address.sheet === id).map(entry => entry.address)

		if (anchors.length === 0) return []

		return [
			...this.recording(
				() =>
					this.batched(() => {
						const graph = this.engine.dependencyGraph

						for (const address of anchors) {
							const vertex = graph.addressMapping.getCell(address)

							if (vertex !== undefined) graph.graph.markNodeAsDirty(vertex)
						}
					}),
				null
			).values()
		]
	}

	private circleHost(): CircleHost {
		const iteration = this.iteration
		const cycled = this.cycled
		const seeding = (): CircleHost["seed"] => (this.inBuild ? this.seeds : null)

		return {
			iteration,
			get seed() {
				return seeding()
			},
			recalculateSeeded: iteration?.recalculateOnLoad === true,
			cycled,
			found: vertices => {
				// Iterating, Excel reports no circle.
				if (iteration !== null) return

				let added = false

				for (const vertex of vertices) {
					if (cycled.has(vertex)) continue

					cycled.add(vertex)
					added = true
				}

				if (added) {
					this.introduced = true
					this.circleVersion++
				}
			},
			left: () => {
				this.circleVersion++
			}
		}
	}

	// The vertex of a formula cell (engine sheet id), if it has one.
	private vertexAt(address: SimpleCellAddress): object | undefined {
		const vertex: unknown = this.engine.dependencyGraph.addressMapping.getCell(address)

		return typeof vertex === "object" && vertex !== null ? vertex : undefined
	}

	// Whether a formula cell (engine sheet id) is on a circle: one in what formulas name, or its own cell read through
	// INDIRECT.
	private circled(address: SimpleCellAddress): boolean {
		if (this.cycled.size > 0) {
			const vertex = this.vertexAt(address)

			if (vertex !== undefined && this.cycled.has(vertex)) return true
		}

		const value = heldValue(this.engine, address)

		return (
			value instanceof DetailedCellError &&
			value.type === ErrorType.CYCLE &&
			value.address === this.engine.simpleCellAddressToString(address, -1)
		)
	}

	// A cell held at its stored result because it was on a circle: still reported as one, not iterating.
	private heldCircle(address: SimpleCellAddress): void {
		if (this.iteration !== null) return

		const vertex = this.vertexAt(address)

		if (vertex === undefined || this.heldCircles.has(vertex)) return

		this.heldCircles.add(vertex)
		this.introduced = true
		this.circleVersion++
	}

	// Every formula cell on a circular reference, by grid sheet index; none while iterating, as Excel reports none.
	// Cells written over or deleted since are let go.
	private circleCells(): CircularCell[] {
		const cells: CircularCell[] = []

		if (this.iteration !== null || (this.cycled.size === 0 && this.heldCircles.size === 0)) return cells

		const service = this.engine.lazilyTransformingAstService
		const graph = this.engine.dependencyGraph.graph as unknown as { hasNode(vertex: object): boolean }

		for (const set of [this.cycled, this.heldCircles]) {
			for (const vertex of set) {
				// One deleted with its rows or columns has no place any more: the engine throws moving its formula with them.
				const address = graph.hasNode(vertex)
					? (vertex as { getAddress(service: unknown): SimpleCellAddress }).getAddress(service)
					: undefined
				const sheet = address === undefined ? -1 : this.sheetIndex(address.sheet)

				if (address === undefined || sheet < 0 || this.vertexAt(address) !== vertex) {
					set.delete(vertex)
					this.circleVersion++

					continue
				}

				cells.push({ sheet, row: address.row, col: address.col })
			}
		}

		return cells
	}

	// Changes to the circular cells since `version` (circularChange's last): the first of each sheet, by row then
	// column, as Excel's status bar names one ("Circular References: B1"), and whether a circle was met that was not
	// one before (Excel's warning shows once for it); null when nothing changed. A cell written over leaves its circle
	// without the engine calculating it again: while there are circles, they are looked over at each call.
	circularChange(version: number): { readonly version: number; readonly cells: CircularCell[]; readonly introduced: boolean } | null {
		if (version === this.circleVersion && !this.introduced && this.cycled.size === 0 && this.heldCircles.size === 0) return null

		const all = this.circleCells()

		if (version === this.circleVersion && !this.introduced) return null

		const first = new Map<number, CircularCell>()

		for (const cell of all) {
			const known = first.get(cell.sheet)

			if (known === undefined || cell.row < known.row || (cell.row === known.row && cell.col < known.col)) first.set(cell.sheet, cell)
		}

		const introduced = this.introduced && first.size > 0

		this.introduced = false

		return { version: this.circleVersion, cells: [...first.values()].sort((a, b) => a.sheet - b.sheet), introduced }
	}

	// A held result as the formula the engine is given.
	private holding(held: HeldResult): string {
		const id = this.heldValues.length

		this.heldValues.push(heldInterpreterValue(held.value))

		return `=${HELD}(${String(id)})`
	}

	private contentOf(content: RawCellContent | HeldResult): RawCellContent {
		return content instanceof HeldResult ? this.holding(content) : content
	}

	// What FILEN.HELD gives in the cell at `address`, recorded as recalculated while an edit is.
	private readonly answer: HeldAnswer = (id, address) => {
		this.recorded?.set(changeKey(address), address)

		const hold = this.unmodeled.get(id)

		if (hold !== undefined) {
			hold.address = address
			hold.due = true
		}

		return this.heldValues[id] ?? new CellError(ErrorType.VALUE)
	}

	private heldBy(address: SimpleCellAddress): void {
		this.noteSpan(address.sheet, address.row, address.col, null)

		const sheet = this.sheetIndex(address.sheet)

		if (sheet >= 0) this.held?.(sheet, address.row, address.col)
	}

	private pending(sheet: number, cell: EngineCell): Pending[] {
		const id = this.sheetIds[sheet]
		return id === undefined || cell.fallback === undefined || cell.content instanceof HeldResult
			? []
			: [{ address: { sheet: id, row: cell.row, col: cell.col }, content: cell.content, fallback: cell.fallback }]
	}

	// What a cell the engine fails on holds instead: its stored result. Null when the engine does not fail on it.
	private failure(cell: Pending): HeldResult | null {
		const value = this.cellValue(this.engine, cell.address)
		const fallback = cell.fallback

		// Not iterating, a formula on a circle the engine draws from what formulas name keeps its stored result: the
		// engine draws one from every cell a range names (INDEX(A1:C1,1,1) in B1) where Excel's calculation may never
		// meet one. Held, the circle is gone.
		if (fallback !== undefined && this.held !== undefined && this.iteration === null && this.cycled.size > 0) {
			const vertex = this.vertexAt(cell.address)

			if (vertex !== undefined && this.cycled.has(vertex)) return new HeldResult(fallback)
		}

		if (!(value instanceof DetailedCellError) || fallback === undefined) {
			return null
		}

		// A whole column read past the engine's end in a way it cannot tell Excel's answer for (functions/blankTails.ts),
		// in this very formula.
		if (value.type === ErrorType.ERROR && value.message === UNMODELED)
			return value.address === this.engine.simpleCellAddressToString(cell.address, -1) ? new HeldResult(fallback) : null

		if (value.type === ErrorType.ERROR) {
			return typeof cell.content !== "string" || !this.engine.validateFormula(cell.content) ? new HeldResult(fallback) : null
		}

		// A legacy array formula has no room to spill over the values the file keeps in its range (the
		// formula's own spill has no origin address; one it inherits has its own). A dynamic array's #SPILL! is its
		// result.
		if (value.type === ErrorType.SPILL) {
			return value.address === undefined && !this.spills.has(changeKey(cell.address)) ? new HeldResult(fallback) : null
		}

		// An unknown function or name in this very formula, not one it inherits; or its own cell read through INDIRECT.
		return (value.type === ErrorType.NAME || (value.type === ErrorType.CYCLE && this.held !== undefined)) &&
			value.address === this.engine.simpleCellAddressToString(cell.address, -1)
			? new HeldResult(fallback)
			: null
	}

	// Replaces formulas the engine fails on with their held results, recording what that recalculates. A second
	// round catches formulas whose own failure an inherited one hid.
	private settle(cells: Pending[], changes: Map<string, RecalculatedCell>): void {
		drain(this.settling(cells, changes))
	}

	// The same, yielding between parts of the cells checked.
	private *settling(cells: Pending[], changes: Map<string, RecalculatedCell>): Generator<void, void> {
		let pending = cells

		for (let round = 0; round < 3 && pending.length > 0; round++) {
			const failing: { cell: Pending; held: HeldResult }[] = []
			let checked = 0

			for (const cell of pending) {
				if (++checked % READ_PART === 0) yield

				const held = this.failure(cell)

				if (held !== null) failing.push({ cell, held })
			}

			if (failing.length === 0) {
				return
			}

			const circled = this.iteration === null ? failing.flatMap(({ cell }) => (this.circled(cell.address) ? [cell.address] : [])) : []

			this.collect(
				this.run(() =>
					this.batched(() => {
						for (const { cell, held } of failing) {
							this.engine.setCellContents(cell.address, this.holding(held))
						}
					})
				),
				changes
			)

			for (const address of circled) this.heldCircle(address)

			for (const { cell } of failing) {
				const key = changeKey(cell.address)

				// The result the file stored did not change.
				changes.delete(key)
				this.recorded?.delete(key)
				this.heldBy(cell.address)
			}

			const failed = new Set(failing.map(({ cell }) => cell))

			pending = pending.filter(cell => !failed.has(cell))
		}
	}

	// A cell's value as the engine exports it, a number rounded from what it holds (heldNumber).
	private cellValue(engine: HyperFormula, address: SimpleCellAddress): ReturnType<HyperFormula["getCellValue"]> {
		const value = heldValue(engine, address)

		return typeof value !== "number" ? value : heldNumber(engine.dependencyGraph.getScalarValue(address))
	}

	private sheetIndex(id: number): number {
		return this.sheetIds.indexOf(id)
	}

	// Each cell a change names, with its value read back once the operation is done: what a batch reports is not
	// always what the cell holds (a formula giving a range, =A1:A3, is reported as spilling its values over the
	// cells below, while it holds #VALUE! and they keep their own).
	private collect(exportedChanges: ReturnType<HyperFormula["batch"]>, into: Map<string, RecalculatedCell>): void {
		drain(this.collecting(exportedChanges, into))
	}

	private *collecting(exportedChanges: ReturnType<HyperFormula["batch"]>, into: Map<string, RecalculatedCell>): Generator<void, void> {
		let read = 0

		for (const change of exportedChanges) {
			if (++read % READ_PART === 0) yield

			if (!("address" in change)) {
				continue
			}

			const sheet = this.sheetIndex(change.address.sheet)

			if (sheet < 0) {
				continue
			}

			const value: unknown = this.cellValue(this.engine, change.address)

			into.set(changeKey(change.address), {
				sheet,
				row: change.address.row,
				col: change.address.col,
				value: exported(value),
				...this.errorOf(value, change.address, id => this.sheetIds.indexOf(id))
			})
		}
	}

	// HyperFormula's batch without its undo grouping, whose bookkeeping costs time quadratic in the operations batched
	// (each walks the batch so far; with undoLimit 0 nothing is ever undone): evaluation suspended for the work and
	// resumed once, as batch does, a throw included.
	// `moved`: the work moves cells (rows or columns inserted or removed), so where whole-column and whole-row
	// references end is read again before anything calculates.
	private batched(work: () => void, moved = false): ReturnType<HyperFormula["batch"]> {
		this.joinManual()
		this.engine.suspendEvaluation()

		try {
			work()
		} catch (error) {
			if (moved) this.whole.reset()

			this.engine.resumeEvaluation()

			throw error
		}

		if (moved) this.whole.reset()

		return this.engine.resumeEvaluation()
	}

	// A call that calculates (batched, movingSteps) while sets of values wait for manual calculation calculates what they
	// changed with its own, reported as its own (its moves applied): the hold ends. What it kept of them needs no
	// release: values carry no stored result to fall back to, and are no held result going stale.
	private joinManual(): void {
		if (this.deferred?.manual === true) this.deferred = null
	}

	// Runs an edit, reporting what it recalculates: the held results whose inputs changed among it (`own`, the
	// edit's own cells, aside).
	private recording(work: () => ReturnType<HyperFormula["batch"]>, own: ReadonlySet<string> | null): Map<string, RecalculatedCell> {
		return drain(this.recordingSteps(work, own))
	}

	// recording in steps: what it changed read back, and the dynamic arrays and INDIRECT followed, a part at a time.
	private *recordingSteps(
		work: () => ReturnType<HyperFormula["batch"]>,
		own: ReadonlySet<string> | null
	): Generator<void, Map<string, RecalculatedCell>> {
		return yield* this.recordedSteps(() => this.run(work), own)
	}

	// The formulas that recorded reads the edit moves, or that it moves themselves: what is recorded does not move with them.
	// And those it moves past the cell they read beside them on another sheet, or that cell past them (crossingFormulas).
	private movedReaders(id: number, { axis, at }: AxisEdit): GraphVertex[] {
		const { addressMapping, graph, lazilyTransformingAstService: service } = this.engine.dependencyGraph
		const readers: GraphVertex[] = []

		for (const { address, vertex, reads } of this.indirectReads.values()) {
			const moved =
				(address.sheet === id && (axis === "rows" ? address.row : address.col) >= at) ||
				reads.some(read => read.sheet === id && (axis === "rows" ? read.endRow : read.endCol) >= at)
			const reader = moved ? ((vertex as GraphVertex | null) ?? addressMapping.getCell(address)) : undefined

			if (reader !== undefined) readers.push(reader)
		}

		for (const [vertex, sheet] of crossingFormulas(this.engine.dependencyGraph)) {
			// Told first, as no edit here changes a formula's sheet: bringing its place up to date moves its syntax too.
			if (sheet !== id && sheet !== null && formulaSheet(vertex) !== id) continue
			// One gone from its cell is not brought up to date: the engine moves no syntax a deletion took.
			if (!graph.hasNode(vertex)) continue

			const address = formulaAddress(vertex, service)

			if (address !== null && (axis === "rows" ? address.row : address.col) >= at) readers.push(vertex)
		}

		return readers
	}

	// The references the defined names hold moved with the rows or columns of sheet `id`, as the engine moves their
	// expressions alone: what reads a name's place (ROW of a LET name bound to it, OFFSET) reads where it is now, and what
	// reads its cells is not calculated again for it, but for a name whose function gives another range now.
	private moveNameValues(id: number, { type, axis, at, count }: AxisEdit): void {
		const graph = this.engine.dependencyGraph
		const service = graph.lazilyTransformingAstService
		const called: { readonly name: NameVertex; readonly vertex: GraphVertex; readonly range: PluginRange }[] = []

		for (const { expression } of graph.namedExpressions.getAllNamedExpressions()) {
			const vertex = graph.addressMapping.getCell(expression.address)

			if (vertex === undefined || formulaAddress(vertex, service) === null) continue

			const name = vertex as unknown as NameVertex & { valueOrUndef(): unknown }
			const value = name.valueOrUndef()
			const range = value instanceof SimpleRangeValue && value.range?.sheet === id ? value.range.shifted(0, 0) : undefined

			if (range === undefined) continue

			const [first, last] = axis === "rows" ? [range.start.row, range.end.row] : [range.start.col, range.end.col]

			if (last < at) continue

			const inserted = type === "insert"
			const before = at <= first
			const shift = inserted ? (before ? count : 0) : -Math.min(count, Math.max(0, first - at))
			const growth = inserted ? (before ? 0 : count) : -Math.max(0, Math.min(last + 1, at + count) - Math.max(first, at))

			if (axis === "rows") {
				range.shiftByRows(shift)
				range.expandByRows(growth)
			} else {
				range.shiftByColumns(shift)
				range.expandByColumns(growth)
			}

			if (range.shouldBeRemoved()) graph.graph.markNodeAsDirty(vertex)
			else if (unwrap(name.getFormula(service)).type === ("FUNCTION_CALL" as PluginAst["type"])) called.push({ name, vertex, range })
			else name.setCellValue(SimpleRangeValue.onlyRange(range, graph))
		}

		if (called.length === 0) return

		const dirty = new Set(graph.graph.getDirtyAndVolatileNodes())

		// After the names they may read. What such a name is calculated from may change in turn: it is calculated again then.
		for (const { name, vertex, range } of called) {
			if (dirty.has(vertex)) continue

			if (sameRange(this.valueOf(name), range)) name.setCellValue(SimpleRangeValue.onlyRange(range, graph))
			else graph.graph.markNodeAsDirty(vertex)
		}
	}

	// What a defined name's expression gives as the cells stand, its reads left as recorded.
	private valueOf(name: NameVertex): unknown {
		const { evaluator, dependencyGraph } = this.engine
		const service = dependencyGraph.lazilyTransformingAstService
		const { interpreter } = evaluator as unknown as {
			readonly interpreter: {
				readonly config: { readonly useArrayArithmetic: boolean }
				evaluateAst(ast: PluginAst, state: unknown): unknown
			}
		}
		const state = {
			formulaAddress: name.getAddress(service),
			arraysFlag: interpreter.config.useArrayArithmetic,
			formulaVertex: name
		}

		return readsInto(
			() => {},
			() => interpreter.evaluateAst(name.getFormula(service), state)
		)
	}

	// A move of rows or columns of sheet `id` recorded in steps: the engine moves its cells with evaluation suspended, then,
	// in a task of its own, calculates what the move changed (each its own engine call, neither of which can be cut).
	private *movingSteps(id: number, edit: AxisEdit, move: () => void): Generator<void, Map<string, RecalculatedCell>> {
		this.joinManual()

		const readers = this.movedReaders(id, edit)

		this.engine.suspendEvaluation()

		try {
			this.run(move)
		} catch (error) {
			this.whole.reset()
			this.engine.resumeEvaluation()

			throw error
		}

		this.whole.reset()

		yield

		return yield* this.recordedSteps(
			() =>
				this.run(() => {
					for (const reader of readers) this.engine.dependencyGraph.graph.markNodeAsDirty(reader)

					this.moveNameValues(id, edit)

					return this.engine.resumeEvaluation()
				}),
			null
		)
	}

	private *recordedSteps(
		work: () => ReturnType<HyperFormula["batch"]>,
		own: ReadonlySet<string> | null
	): Generator<void, Map<string, RecalculatedCell>> {
		const changes = new Map<string, RecalculatedCell>()
		const recorded = new Map<string, SimpleCellAddress>()
		let exportedChanges: ReturnType<HyperFormula["batch"]>

		this.recorded = recorded

		try {
			exportedChanges = work()
		} finally {
			this.recorded = null
		}

		yield* this.collecting(exportedChanges, changes)
		this.staled(recorded, own, changes)
		yield* this.following(changes)

		return changes
	}

	private staled(
		recorded: ReadonlyMap<string, SimpleCellAddress>,
		own: ReadonlySet<string> | null,
		changes: Map<string, RecalculatedCell>
	): void {
		for (const [key, address] of recorded) {
			const sheet = this.sheetIndex(address.sheet)

			if (sheet < 0 || own?.has(key) === true || changes.has(key)) continue

			const value: unknown = this.cellValue(this.engine, address)

			changes.set(key, {
				sheet,
				row: address.row,
				col: address.col,
				value: exported(value),
				...this.errorOf(value, address, id => this.sheetIds.indexOf(id)),
				stale: true
			})
		}
	}

	// Sets cells and returns every cell whose value changed as a result, the set ones included (except
	// formulas that fell back to their stored result, which did not change), and the held results it made stale.
	// While evaluation is held it only writes them and returns nothing: releaseEvaluation reports them.
	set(sheet: number, cells: readonly EngineCell[]): RecalculatedCell[] {
		const id = this.sheetIds[sheet]

		if (id === undefined || cells.length === 0) {
			return []
		}

		// Under manual calculation values alone are written with evaluation held; a formula first calculates what was.
		if (this.manual && (this.deferred === null || this.deferred.manual)) {
			if (!cells.every(cell => this.plainValue(id, cell))) {
				if (this.deferred !== null) return joined(drain(this.releasing(true)), this.set(sheet, cells))
			} else if (this.deferred === null) this.holdManual()
		}

		const heavy = this.held === undefined ? null : this.outgrows(id, cells)

		if (heavy !== null) {
			if (this.deferred === null) return [...this.rebuildWith(sheet, cells, heavy).values()]
			// Held for manual calculation: calculated, as the build calculates every formula.
			if (this.deferred.manual) return joined(drain(this.releasing(true)), [...this.rebuildWith(sheet, cells, heavy).values()])

			// Built again from what it holds: what was held is recalculated first, then held again.
			const earlier = drain(this.releasing(true))
			const rebuilt = this.rebuildWith(sheet, cells, heavy)

			this.holdEvaluation()

			if (this.deferred !== null) this.deferred.results = this.amended(earlier, rebuilt)

			return []
		}

		const deferred = this.deferred

		if (deferred !== null) {
			this.write(id, sheet, cells)

			if (!deferred.formulas && !cells.every(cell => this.plainValue(id, cell))) deferred.formulas = true

			for (const cell of cells) {
				const key = changeKey({ sheet: id, row: cell.row, col: cell.col })

				deferred.own.add(key)

				if (deferred.held !== deferred.own) deferred.held.add(key)

				appendAll(deferred.pending, this.pending(sheet, cell))
				deferred.written.push(sheet, cell.row, cell.col)
				this.noteTotal(id, cell.row, cell.col, cell.content instanceof HeldResult ? null : cell.content)
			}

			return []
		}

		const own = new Set(cells.map(cell => changeKey({ sheet: id, row: cell.row, col: cell.col })))
		const changes = this.recording(() => this.batched(() => this.write(id, sheet, cells)), own)

		this.settle(
			cells.flatMap(cell => this.pending(sheet, cell)),
			changes
		)

		for (const cell of cells) this.noteTotal(id, cell.row, cell.col, cell.content instanceof HeldResult ? null : cell.content)

		drain(
			this.reporting(
				changes,
				cells.flatMap(cell => [sheet, cell.row, cell.col])
			)
		)

		return [...changes.values()]
	}

	// Whether the engine holds `cell` as it would be written: a formula taken as given (not held, spilled or rewritten)
	// whose text reads back the same. Giving it again would only recalculate what it already calculated.
	holds(sheet: number, cell: EngineCell): boolean {
		const id = this.sheetIds[sheet]
		const content = cell.content

		if (id === undefined || cell.spill !== undefined || typeof content !== "string" || !content.startsWith("=")) return false

		const address = { sheet: id, row: cell.row, col: cell.col }

		return !this.spills.has(changeKey(address)) && this.engine.getCellFormula(address) === content
	}

	// Holds evaluation: sets write their cells and nothing is recalculated until releaseEvaluation, which works out
	// everything they changed once (a long write its caller slices: a total over the cells is not recalculated for
	// each part). Only sets may run while it is held.
	holdEvaluation(): void {
		if (this.deferred !== null) {
			// Held for manual calculation already: the holder's release decides.
			if (this.deferred.manual) this.deferred.held = new Set()

			this.deferred.manual = false

			return
		}

		this.engine.suspendEvaluation()

		const own = new Set<string>()

		this.deferred = { own, held: own, pending: [], written: [], results: [], manual: false, formulas: false }
	}

	private holdManual(): void {
		this.holdEvaluation()

		if (this.deferred !== null) this.deferred.manual = true
	}

	// Under precision as displayed, a formula's number (grid sheet index, row, col) as its cell shows it; null calculates
	// at full precision. Only what calculates from here on is rounded so: the caller gives the formulas again.
	setDisplayed(displayed: ((sheet: number, row: number, col: number, value: number) => number) | null): void {
		this.displayed =
			displayed === null
				? null
				: (id, row, col, value) => {
						const sheet = this.building === null ? this.sheetIndex(id) : (this.building[id] ?? -1)

						return sheet < 0 ? value : displayed(sheet, row, col, value)
					}
	}

	// Whether sets of values leave evaluation held for manual calculation (releaseManual calculates what they changed).
	setManual(manual: boolean): void {
		this.manual = manual
	}

	// Whether sets wait, held for manual calculation.
	get manualHeld(): boolean {
		return this.deferred?.manual === true
	}

	// Calculate Now: what the sets manual calculation held changed, recalculated and returned as set returns it.
	async releaseManual(clock?: SliceClock): Promise<RecalculatedCell[]> {
		return this.deferred?.manual === true ? await runSliced(this.releasing(true), clock) : []
	}

	// releaseManual in one call (an engine about to go).
	releaseManualNow(): RecalculatedCell[] {
		return this.deferred?.manual === true ? drain(this.releasing(true)) : []
	}

	// Whether a cell written leaves what reads it alone to wait for manual calculation: a value, not a formula, a held
	// result or a dynamic array's cell (whose spill would stand until then).
	private plainValue(id: number, cell: EngineCell): boolean {
		const content = cell.content

		return (
			cell.spill === undefined &&
			!(content instanceof HeldResult) &&
			!(typeof content === "string" && content.startsWith("=")) &&
			!this.spills.has(changeKey({ sheet: id, row: cell.row, col: cell.col }))
		)
	}

	// Recalculates what the sets since holdEvaluation changed, in one task of the engine's, and returns it as set
	// returns it, the changed cells read back in slices of `clock`; with `report` false returns nothing and spares
	// reading them (a caller that has the results already: an undo).
	async releaseEvaluation(report = true, clock?: SliceClock): Promise<RecalculatedCell[]> {
		const deferred = this.deferred

		// Under manual calculation values alone stay held until releaseManual.
		if (this.manual && deferred !== null && !deferred.formulas && deferred.results.length === 0) {
			deferred.manual = true

			return []
		}

		return await runSliced(this.releasing(report), clock)
	}

	private *releasing(report: boolean): Generator<void, RecalculatedCell[]> {
		const deferred = this.deferred

		if (deferred === null) return []

		this.deferred = null
		this.keepWritten(deferred.held)
		this.snapshotSpills()

		if (!report) {
			const resumed = this.run(() => this.engine.resumeEvaluation())
			const changes = new Map<string, RecalculatedCell>()

			yield* this.settling(deferred.pending, changes)

			// What the dynamic arrays recalculated spill is written, and what INDIRECT reads followed, unreported as the
			// rest: only then is what was recalculated read back.
			if (this.spills.size > 0 || this.indirectReads.size > 0) {
				yield* this.collecting(resumed, changes)
				yield* this.following(changes)
			}

			return []
		}

		const changes = new Map<string, RecalculatedCell>()
		const recorded = new Map<string, SimpleCellAddress>()
		let exportedChanges: ReturnType<HyperFormula["batch"]>

		this.recorded = recorded

		try {
			exportedChanges = this.run(() => this.engine.resumeEvaluation())
		} finally {
			this.recorded = null
		}

		yield* this.collecting(exportedChanges, changes)
		this.staled(recorded, deferred.own, changes)
		yield* this.settling(deferred.pending, changes)
		yield* this.reporting(changes, deferred.written)
		yield* this.following(changes)

		return this.amended(deferred.results, changes)
	}

	// `results` with what changed after them (every cell written since among it), without what an array spilled into a
	// cell that did: it holds what was written or spilled there since.
	private amended(results: readonly RecalculatedCell[], changes: ReadonlyMap<string, RecalculatedCell>): RecalculatedCell[] {
		const kept = results.filter(
			cell =>
				cell.spilled !== true || !changes.has(changeKey({ sheet: this.sheetIds[cell.sheet] ?? -1, row: cell.row, col: cell.col }))
		)

		return [...kept, ...changes.values()]
	}

	// The dynamic arrays as the cells given leave them: one written anew, or (its cell written over) what it spilled to be
	// cleared, but where the cells written with it hold values: those are their own, the same or not. Gives the cells
	// whose array stays the one it was, with it.
	private writtenSpills(id: number, cells: readonly EngineCell[]): ReadonlyMap<EngineCell, Spill> {
		const kept = new Map<EngineCell, Spill>()
		// Whether each cell written is given a value, read once, when an array's cell is written over.
		let written: Map<number, boolean> | null = null
		const given = (): ReadonlyMap<number, boolean> =>
			(written ??= new Map(
				cells.map(cell => [cellKey(cell.row, cell.col), cell.content !== null && cell.content !== undefined && cell.content !== ""])
			))

		for (const cell of cells) {
			if (cell.spill === undefined && this.spills.size === 0) continue

			const address = { sheet: id, row: cell.row, col: cell.col }
			const spill = this.spills.get(changeKey(address))

			if (cell.spill !== undefined && (spill === undefined || cell.restored === true))
				this.ownSpill(address, cell.spill, { content: cell.content, emptied: cell.emptied, fixed: cell.fixed, own: cell.own })
			else if (cell.spill !== undefined && spill !== undefined) {
				spill.fixed = cell.fixed
				kept.set(cell, spill)
			} else if (spill !== undefined) {
				spill.next = { values: [], blocked: true, removed: true }
				spill.values = spill.values.map((line, row) =>
					line.map((value, col) => (given().get(cellKey(cell.row + row, cell.col + col)) === true ? undefined : value))
				)
			}
		}

		return kept
	}

	// The cells given, one by one, evaluation suspended by the caller.
	private write(id: number, sheet: number, cells: readonly EngineCell[]): void {
		// Value cells held apart made vertices of their own at once (each alone walks the sheet's ranges).
		if (cells.length > 1)
			materialize(
				this.engine.dependencyGraph,
				cells.map(cell => ({ sheet: id, row: cell.row, col: cell.col }))
			)

		// The sheets as far as the engine has seen them and the cells written here reach, read once, when a formula needs
		// them.
		let known: SheetExtent[] | null = null
		const extents = (): SheetExtent[] =>
			(known ??= this.sheetExtents().map((extent, index) =>
				index === sheet ? { ...extent, height: Math.max(extent.height, height), width: Math.max(extent.width, width) } : extent
			))
		// A formula's whole ranges read as far as every cell written here makes the sheet reach, whatever their order.
		let height = 0
		let width = 0

		for (const cell of cells) {
			if (cell.content === null || cell.content === undefined || cell.content === "") continue

			height = Math.max(height, cell.row + 1)
			width = Math.max(width, cell.col + 1)
		}

		const own = this.sheetNames[sheet] ?? ""
		const options: Unreadable = {
			reach: this.reach,
			block: this.block,
			cut: this.cut,
			link: this.editLink,
			named: this.named(),
			extentOf: extent => {
				const linked = this.extentOf(extent)

				return this.whole.linked(extent.name, own)
					? { height: Math.max(linked.height, height), width: Math.max(linked.width, width) }
					: linked
			}
		}

		const kept = this.writtenSpills(id, cells)

		for (const cell of cells) {
			const address = { sheet: id, row: cell.row, col: cell.col }
			const spill = kept.get(cell)

			// Any cell written, a held one too, can move where whole columns and rows end.
			if (cell.content !== null && cell.content !== undefined && cell.content !== "") this.whole.written(id, cell.row, cell.col)

			this.noteSpan(id, cell.row, cell.col, null)

			try {
				const given = spanned(cell.content, this.sheetNames)
				const read = typeof given === "string" && given.startsWith("=") ? unreadable(given, extents(), sheet, options) : null
				const reason = this.held === undefined ? null : read

				// A formula reading its own cell is a circle: held at its stored result now, rather than found by the
				// engine and held after it calculated everything reading it (a second recalculation). Iterating, it is
				// calculated.
				if (
					reason === null &&
					this.held !== undefined &&
					this.iteration === null &&
					cell.fallback !== undefined &&
					readsItself(given, sheet, cell.row, cell.col, this.sheetNames)
				) {
					this.engine.setCellContents(address, this.holding(new HeldResult(cell.fallback)))
					this.heldBy(address)
					this.heldCircle(address)

					continue
				}

				if (reason !== null) {
					this.engine.setCellContents(address, this.holding(new HeldResult(cell.fallback ?? unreadableShows(reason))))
					this.heldBy(address)
				} else {
					const content = this.contentOf(given)
					const over = typeof content === "string" ? spill : undefined
					const before = over === undefined ? undefined : this.engine.getCellFormula(address)

					this.engine.setCellContents(address, content)

					if (over !== undefined && typeof cell.content === "string") {
						// Another formula over one that spilled: what that gave is cleared where this one gives nothing (spilled).
						if (!this.sameSpill(over, before, this.engine.getCellFormula(address), cell.content))
							over.next = { values: [[EmptyValue]], blocked: false }

						over.formula = cell.content
					}

					if (givenAgain(cell.content, given)) this.noteSpan(id, cell.row, cell.col, cell.content)

					// A spilled array fills cells besides its own.
					if (typeof content === "string" && content.startsWith("=") && this.engine.isCellPartOfArray(address)) this.whole.reset()
				}
			} catch {
				// A formula the parser overflows on: it holds what it stored, or reads as unparseable.
				const stored = cell.fallback

				this.engine.setCellContents(address, stored === undefined ? UNPARSEABLE : this.holding(new HeldResult(stored)))

				if (stored !== undefined) this.heldBy(address)
			}
		}

		// Evaluation held, the rest of what an array put back spilled may come with a later part (releasing).
		if (this.deferred === null) this.snapshotSpills()

		if (this.newlyCut.length === 0) return

		// The cells written since the engine last calculated, with the result each one's file stored: what they hold now
		// is no result yet.
		const fresh = new Map<string, RawCellContent | undefined>()

		for (const entry of this.deferred?.pending ?? []) fresh.set(changeKey(entry.address), entry.fallback)
		for (const key of this.deferred?.own ?? []) if (!fresh.has(key)) fresh.set(key, undefined)
		for (const cell of cells) fresh.set(changeKey({ sheet: id, row: cell.row, col: cell.col }), cell.fallback)

		this.holdPairsCut(fresh)
	}

	// Holds the formulas the engine was given before a block past MAX_RANGE_CELLS of rows in newlyCut that pair a smaller
	// block of those rows with a range of other rows: from the next calculation on that block is read cut short
	// (wholeRanges.ts) beside one read whole, as unreadable holds such a formula given after it. Each keeps the result it
	// has; one written since the engine last calculated (`fresh`, by changeKey), the result its file stored. Run with
	// evaluation suspended.
	private holdPairsCut(fresh: ReadonlyMap<string, RawCellContent | undefined> = new Map()): void {
		if (this.newlyCut.length === 0) return

		const graph = this.engine.dependencyGraph
		// The vertices reading a smaller block of those rows: formulas, and the defined names whose readers are added.
		const readers = new Set<GraphVertex>()

		for (const span of this.newlyCut.splice(0)) {
			const id = this.engine.getSheetId(span.sheet)

			if (
				id === undefined ||
				!this.whole.spansHuge(graph, { sheet: id, start: { row: span.first, col: 0 }, end: { row: span.last, col: 0 } })
			)
				continue

			for (const vertex of graph.rangeMapping.rangesInSheet(id)) {
				const { start, end } = vertex.range

				if (start.row !== span.first || end.row !== span.last) continue
				if ((end.row - start.row + 1) * (end.col - start.col + 1) > MAX_RANGE_CELLS) continue

				for (const reader of graph.graph.adjacentNodes(vertex)) readers.add(reader)
			}
		}

		if (readers.size === 0) return

		const service = this.engine.lazilyTransformingAstService
		const extents = this.sheetExtents()
		const named = this.named()

		// A set visits what is added while it is walked: the readers of a name are walked too.
		for (const reader of readers) {
			const address = formulaAddress(reader, service)

			if (address === null) continue

			if (address.sheet < 0) {
				for (const next of graph.graph.adjacentNodes(reader)) readers.add(next)

				continue
			}

			const sheet = this.sheetIndex(address.sheet)
			const formula = this.engine.getCellFormula(address)

			if (sheet < 0 || formula === undefined) continue

			const pairs: BlockSpan[] = []

			if (unreadable(this.readable(formula), extents, sheet, { named, pairing: pairs, deferred: [] }) !== null) continue
			if (!pairs.some(block => this.cut(block.sheet.name, block.first, block.last))) continue

			const key = changeKey(address)
			const kept = fresh.has(key) ? fresh.get(key) : rawValue(this.cellValue(this.engine, address))

			this.engine.setCellContents(address, this.holding(new HeldResult(kept ?? unreadableShows("range"))))
			this.heldBy(address)
		}
	}

	// A set cell whose value is what it was is not reported by the engine, though the caller wrote it anew: added
	// (`written`: sheet index, row, col triples). Yields between parts.
	private *reporting(changes: Map<string, RecalculatedCell>, written: readonly number[]): Generator<void, void> {
		for (let k = 0; k + 2 < written.length; k += 3) {
			if (k > 0 && k % (3 * READ_PART) === 0) yield

			const sheet = written[k] ?? 0
			const id = this.sheetIds[sheet]

			if (id === undefined) continue

			const address = { sheet: id, row: written[k + 1] ?? 0, col: written[k + 2] ?? 0 }
			const key = changeKey(address)

			if (changes.has(key)) continue

			const value: unknown = this.cellValue(this.engine, address)

			changes.set(key, {
				sheet,
				row: address.row,
				col: address.col,
				value: exported(value),
				...this.errorOf(value, address, id => this.sheetIds.indexOf(id))
			})
		}
	}

	// Whether a result is the engine failing rather than the formula (a function it lacks, syntax it cannot
	// read, an array it spills where Excel does not): the file's own result is kept.
	static unsupported(value: unknown): boolean {
		return value === "#NAME?" || value === PARSE_ERROR || value === "#SPILL!" || value === CYCLE
	}

	// A finite number at the 15 digits a result holds (heldNumber); a file's own result keeps all its digits.
	static held(value: number): number {
		return heldDigits(value)
	}

	// Whether the engine can insert or delete these rows or columns (it cannot move a spilled array onto
	// cells it would cover, nor grow a sheet past its size), or why not.
	moveRefusal(sheet: number, edit: AxisEdit): "spill" | "tooLarge" | null {
		const id = this.sheetIds[sheet]

		if (id === undefined) {
			return null
		}

		const span: [number, number] = [edit.at, edit.count]

		if (edit.type === "insert") {
			if (this.outgrownBy(id, edit)) return "tooLarge"

			return (edit.axis === "rows" ? this.engine.isItPossibleToAddRows(id, span) : this.engine.isItPossibleToAddColumns(id, span))
				? null
				: "spill"
		}

		if (this.removedCopies(id, edit.axis, edit.count) > MAX_COPIED_CELLS) return "tooLarge"

		return (edit.axis === "rows" ? this.engine.isItPossibleToRemoveRows(id, span) : this.engine.isItPossibleToRemoveColumns(id, span))
			? null
			: "spill"
	}

	// Whether an insert inside a block of cells the engine reads (A1:Z2, rows inserted at row 2) makes it past
	// MAX_RANGE_CELLS: the engine widens the block and reads its every address, the empty ones too. A block past it
	// already is read as far as blockRead, which rows inserted before the sheet's last filled one move further, as they
	// do a whole column or row's (readsPast).
	private outgrownBy(id: number, edit: AxisEdit): boolean {
		const rows = edit.axis === "rows"
		const graph = this.engine.dependencyGraph
		const extent = this.whole.extent(graph, id)
		// Where the sheet's filled cells end once the insert moved them.
		const filled = rows && edit.at < extent.height ? extent.height + edit.count : extent.height

		if (filled > extent.height && this.blocksPast(id, filled)) return true

		if (edit.at < (rows ? extent.height : extent.width)) {
			const linked = this.whole.groupExtent(graph, id)
			const height = rows ? Math.max(linked.height, extent.height + edit.count) : linked.height
			const width = rows ? linked.width : Math.max(linked.width, extent.width + edit.count)

			if (this.readsPast(this.whole.groupNames(graph, id), height, width)) return true
		}

		for (const vertex of this.engine.dependencyGraph.rangeMapping.rangesInSheet(id)) {
			const { start, end } = vertex.range
			const height = end.row - start.row + 1
			const width = end.col - start.col + 1

			if (!Number.isFinite(height) || !Number.isFinite(width)) continue

			const first = rows ? start.row : start.col
			const last = rows ? end.row : end.col

			if (edit.at <= first || edit.at > last) continue

			const grownRows = rows ? height + edit.count : height
			const grownWidth = rows ? width : width + edit.count

			if (grownRows * grownWidth <= MAX_RANGE_CELLS) continue
			// A block within it joins an empty cell to every address added; one past it already (sparseRanges.ts joins
			// it to its stored cells alone) is read as far as the sheet's cells reach once they moved too (blockRead).
			if (height * width <= MAX_RANGE_CELLS) return true
			if (blockRead(grownRows, grownWidth, filled) * grownWidth > MAX_RANGE_CELLS) return true
		}

		return false
	}

	canMove(sheet: number, edit: AxisEdit): boolean {
		return this.moveRefusal(sheet, edit) === null
	}

	// The cells the engine copies to remove rows or columns of a sheet: each one across the sheet's whole width or
	// height as it has seen it.
	private removedCopies(id: number, axis: SizeAxis, count: number): number {
		const { width, height } = this.engine.getSheetDimensions(id)

		return count * (axis === "rows" ? width : height)
	}

	private ensureCopies(cells: number): void {
		if (cells > MAX_COPIED_CELLS) throw new EngineLimitError()
	}

	// `restores`: the insert undoes the remove just made of the same rows or columns (the edit's undo, never a new
	// insert), so the defined names that remove cut are put back as they were.
	insert(sheet: number, axis: SizeAxis, at: number, count: number, restores = false): RecalculatedCell[] {
		return drain(this.inserting(sheet, axis, at, count, restores))
	}

	// insert, a part at a time between yields to `clock` (what a dynamic array spills through the rows written again).
	async insertSliced(
		sheet: number,
		axis: SizeAxis,
		at: number,
		count: number,
		clock?: SliceClock,
		restores = false
	): Promise<RecalculatedCell[]> {
		return await runSliced(this.inserting(sheet, axis, at, count, restores), clock)
	}

	private *inserting(sheet: number, axis: SizeAxis, at: number, count: number, restores: boolean): Generator<void, RecalculatedCell[]> {
		const id = this.sheetIds[sheet]

		if (id === undefined) return []

		const edit: AxisEdit = { type: "insert", axis, at, count }
		const cut = restores ? this.takeCut(sheet, edit) : undefined

		// The deletion this undoes was made on another engine (dropped and built again since, from a workbook whose names
		// it had cut: those are #REF! here or missing) or its record fell past MAX_CUT_RECORDS: what it cut cannot be put
		// back here. Refused before anything moves, so the caller drops the engine and builds it again from the reverted
		// workbook.
		if (restores && cut === undefined) throw new EngineStaleError()

		this.moveTotals(id, axis, at, count)
		this.moveSpills(id, axis, at, count)
		const restored = this.shiftNames(sheet, edit, restores, cut)

		// In runs: the engine spreads the new rows into one call, which a large insert overflows.
		const changes = yield* this.movingSteps(id, edit, () => {
			for (let done = 0; done < count; done += INSERT_RUN) {
				const run = Math.min(INSERT_RUN, count - done)

				if (axis === "rows") this.engine.addRows(id, [at, run])
				else this.engine.addColumns(id, [at, run])
			}

			this.respan(id, edit)
			this.restoreNames(restored)
		})

		return [...changes.values()]
	}

	// `reverts`: the remove undoes the insert just made of the same rows or columns (the edit's undo, never a new
	// deletion), which no later insert puts back.
	remove(sheet: number, axis: SizeAxis, at: number, count: number, reverts = false): RecalculatedCell[] {
		return drain(this.removing(sheet, axis, at, count, reverts))
	}

	// remove, a part at a time between yields to `clock`.
	async removeSliced(
		sheet: number,
		axis: SizeAxis,
		at: number,
		count: number,
		clock?: SliceClock,
		reverts = false
	): Promise<RecalculatedCell[]> {
		return await runSliced(this.removing(sheet, axis, at, count, reverts), clock)
	}

	// Marks the whole-column and whole-row references of a sheet read again as `count` of its rows or columns go from `at`,
	// evaluation suspended, before they do: the engine sees only the cells removed. Along the axis removed (whole columns as
	// rows go) they keep their size while the cells past those lines move up: none where the sheet's whole references hold
	// nothing there. Across it, those crossing the lines lose them.
	private markWhole(id: number, { axis, at, count }: AxisEdit): void {
		const graph = this.engine.dependencyGraph
		const ranges = graph.graph.getInfiniteRanges()

		if (ranges.length === 0) return

		const moves = this.whole.localEnd(graph, id, axis === "rows") > at + count

		for (const vertex of ranges) {
			const range = (vertex as { readonly range?: PluginRange }).range

			if (range?.sheet !== id) continue

			const [first, last] = axis === "rows" ? [range.start.row, range.end.row] : [range.start.col, range.end.col]

			if (last === Number.POSITIVE_INFINITY ? moves : first < at + count && last >= at) graph.graph.markNodeAsDirty(vertex)
		}
	}

	private *removing(sheet: number, axis: SizeAxis, at: number, count: number, reverts: boolean): Generator<void, RecalculatedCell[]> {
		const id = this.sheetIds[sheet]

		if (id === undefined) return []

		this.ensureCopies(this.removedCopies(id, axis, count))
		this.moveTotals(id, axis, at, -count)

		const edit: AxisEdit = { type: "delete", axis, at, count }
		const renamed = this.shiftNames(sheet, edit, reverts)
		const orphans = this.moveSpills(id, axis, at, -count)
		const changes = yield* this.movingSteps(id, edit, () => {
			this.markWhole(id, edit)

			if (axis === "rows") this.engine.removeRows(id, [at, count])
			else this.engine.removeColumns(id, [at, count])

			this.respan(id, edit)
			this.restoreNames(renamed)
		})

		yield* this.orphanedSpills(orphans, changes)

		return [...changes.values()]
	}

	// Adds a sheet last; what INDIRECT names by sheet name may be it now: every INDIRECT is calculated again, and what that
	// changes returned.
	addSheet(name: string): RecalculatedCell[] {
		return drain(this.insertingSheet(this.sheetIds.length, name))
	}

	// Inserts an empty sheet at grid index `sheet` (its cells given after it with set), the sheets from there on one
	// further: 3-D spans taking it in read it, and every INDIRECT is calculated again; what that changes returned.
	insertSheet(sheet: number, name: string): RecalculatedCell[] {
		return drain(this.insertingSheet(sheet, name))
	}

	// insertSheet, a part at a time between yields to `clock`.
	async insertSheetSliced(sheet: number, name: string, clock?: SliceClock): Promise<RecalculatedCell[]> {
		return await runSliced(this.insertingSheet(sheet, name), clock)
	}

	private *insertingSheet(sheet: number, name: string): Generator<void, RecalculatedCell[]> {
		const at = Math.max(0, Math.min(sheet, this.sheetIds.length))
		const before = this.sheetNames
		const changes = yield* this.recordingSteps(
			() =>
				this.batched(() => {
					const added = this.engine.addSheet(name)
					const id = this.engine.getSheetId(added)

					if (id === undefined) throw new Error(`spreadsheet: engine has no sheet ${name}`)

					this.renumberScopes(scope => (scope >= at ? scope + 1 : scope))
					this.sheetIds.splice(at, 0, id)
					this.sheetNames = [...before.slice(0, at), added, ...before.slice(at)]
					this.sheetsChanged = true
					this.respell(before)
					this.resheet()
				}),
			null
		)

		return [...changes.values()]
	}

	// The cells holding INDIRECT as last calculated, by grid sheet index.
	indirectCells(): { sheet: number; row: number; col: number }[] {
		const cells: { sheet: number; row: number; col: number }[] = []

		for (const { address } of this.indirectReads.values()) {
			const sheet = this.sheetIndex(address.sheet)

			if (sheet >= 0) cells.push({ sheet, row: address.row, col: address.col })
		}

		return cells
	}

	// The sheets' names changed: INDIRECT, volatile in Excel, calculated again at once (each one, those that named no
	// sheet the workbook had too).
	private *sheetNamesChanged(): Generator<void, RecalculatedCell[]> {
		const changes = new Map<string, RecalculatedCell>()

		yield* this.following(changes, true)

		return [...changes.values()]
	}

	// Removes the last sheet (an added one being undone).
	removeLastSheet(): RecalculatedCell[] {
		return drain(this.removingSheet(this.sheetIds.length - 1))
	}

	// Removes the sheet at grid index `sheet`, the sheets after it one nearer: its own names go, 3-D spans that took it in
	// read the sheets left, what read it reads a sheet the engine no longer has (#REF!), and every INDIRECT is calculated
	// again; what that changes returned.
	removeSheet(sheet: number): RecalculatedCell[] {
		return drain(this.removingSheet(sheet))
	}

	// removeSheet, a part at a time between yields to `clock`.
	async removeSheetSliced(sheet: number, clock?: SliceClock): Promise<RecalculatedCell[]> {
		return await runSliced(this.removingSheet(sheet), clock)
	}

	private *removingSheet(sheet: number): Generator<void, RecalculatedCell[]> {
		const id = this.sheetIds[sheet]

		if (id === undefined) return []

		const { width, height } = this.engine.getSheetDimensions(id)

		this.ensureCopies(width * height)

		const before = this.sheetNames

		// A name of the sheet's own goes with it (the engine drops its own copy), and the deletions made on it with their
		// undo; another sheet's deletion stays though it no longer holds a name: its undo still takes its own record.
		this.renumberScopes(scope => (scope === sheet ? null : scope > sheet ? scope - 1 : scope))
		this.sheetIds.splice(sheet, 1)
		this.sheetNames = before.filter((_name, index) => index !== sheet)
		this.totals.delete(id)
		this.pivotCells.delete(id)
		this.spans.delete(id)
		this.whole.reset()

		for (const [key, entry] of this.spills) if (entry.address.sheet === id) this.spills.delete(key)

		this.sheetsChanged = true

		const changes = yield* this.recordingSteps(
			() =>
				this.batched(() => {
					this.engine.removeSheet(id)
					this.respell(before)
					this.resheet()
				}),
			null
		)

		return [...changes.values()]
	}

	// Moves the sheet at grid index `from` to `to`, the sheets between one place over: 3-D spans read the sheets now
	// between their ends; what that changes returned.
	moveSheet(from: number, to: number): RecalculatedCell[] {
		return drain(this.movingSheet(from, to))
	}

	private *movingSheet(from: number, to: number): Generator<void, RecalculatedCell[]> {
		const count = this.sheetIds.length

		if (from === to || from < 0 || to < 0 || from >= count || to >= count) return []

		const before = this.sheetNames
		// Grid index before → after.
		const order = before.map((_name, index) => index)

		order.splice(to, 0, ...order.splice(from, 1))

		const placed = new Array<number>(count)

		order.forEach((was, index) => {
			placed[was] = index
		})

		const ids = order.map(index => this.sheetIds[index] ?? -1)

		this.renumberScopes(scope => placed[scope] ?? scope)
		spliceAll(this.sheetIds, 0, count, ids)
		this.sheetNames = order.map(index => before[index] ?? "")

		if (this.spans.size === 0 && this.sheetReaders.size === 0) return []

		const changes = yield* this.recordingSteps(
			() =>
				this.batched(() => {
					this.respell(before)
					this.resheet()
				}),
			null
		)

		return [...changes.values()]
	}

	// The defined names' scopes and the deletion records' sheets after the sheets' grid indices changed: `map` gives an
	// index's new one, null for a sheet gone (its names and records go with it).
	private renumberScopes(map: (index: number) => number | null): void {
		const scoped = (named: EngineName): EngineName | null => {
			if (named.scope === undefined) return named

			const scope = map(named.scope)

			return scope === null ? null : scope === named.scope ? named : { ...named, scope }
		}
		const keyOf = (named: EngineName): string => `${String(named.scope ?? -1)}|${named.name.toUpperCase()}`
		const names = [...this.definedNames.values()]

		this.definedNames.clear()

		for (const named of names) {
			const next = scoped(named)

			if (next !== null) this.definedNames.set(keyOf(next), next)
		}

		for (let index = this.cutNames.length - 1; index >= 0; index--) {
			const cut = this.cutNames[index]

			if (cut === undefined) continue

			const sheet = map(cut.sheet)

			if (sheet === null) {
				this.cutNames.splice(index, 1)

				continue
			}

			const entries = new Map<string, CutName>()

			for (const entry of cut.names.values()) {
				const before = scoped(entry.before)

				if (before !== null) entries.set(keyOf(before), { ...entry, before })
			}

			this.cutNames[index] = { ...cut, sheet, names: entries }
		}
	}

	// The formulas that read the sheets' order or count (SHEET, SHEETS) calculated again, after sheets were inserted,
	// removed or moved; those gone from the engine let go of. Run with evaluation suspended.
	private resheet(): void {
		const graph = this.engine.dependencyGraph.graph

		for (const vertex of this.sheetReaders) {
			if (graph.hasNode(vertex)) graph.markNodeAsDirty(vertex)
			else this.sheetReaders.delete(vertex)
		}

		this.sheetReadersKept = this.sheetReaders.size
	}

	// The SHEET and SHEETS readers the engine no longer holds (their formula given again, cleared or deleted) let go of,
	// with the result each still caches.
	private pruneSheetReaders(): void {
		const graph = this.engine.dependencyGraph.graph

		for (const vertex of this.sheetReaders) {
			if (!graph.hasNode(vertex)) this.sheetReaders.delete(vertex)
		}

		this.sheetReadersKept = this.sheetReaders.size
	}

	// The formulas with a 3-D reference given again where the sheets their spans take in changed from `before` (the
	// grid's sheet names before a sheet was added, removed or moved). Run with evaluation suspended.
	private respell(before: readonly string[]): void {
		for (const [owner, cells] of this.spans) {
			for (const [key, formula] of cells) {
				const now = spanned(formula, this.sheetNames)

				// One that no longer spans (an end gone): its caller gives the rewritten formula.
				if (now === formula || now === spanned(formula, before)) continue

				this.engine.setCellContents({ sheet: owner, row: cellKeyRow(key), col: cellKeyCol(key) }, now)
			}
		}
	}

	// The defined names given anew (added, or their expression changed: `named`) and taken away (`removed`, by name and
	// grid scope), as a build would hold them: what reads them recalculated, and every INDIRECT, which may read one by
	// its text; what that changes returned. Throws EngineStaleError, changing nothing, where the engine cannot hold a
	// name as given (syntax it has no reading for, a whole column or row past what it reads): the caller builds it again.
	setNames(
		named: readonly EngineName[],
		removed: readonly { readonly name: string; readonly scope: number | undefined }[] = []
	): RecalculatedCell[] {
		return drain(this.settingNames(named, removed))
	}

	private *settingNames(
		named: readonly EngineName[],
		removed: readonly { readonly name: string; readonly scope: number | undefined }[]
	): Generator<void, RecalculatedCell[]> {
		if (named.length === 0 && removed.length === 0) return []

		const keyOf = (name: string, scope: number | undefined): string => `${String(scope ?? -1)}|${name.toUpperCase()}`
		const scopeId = (scope: number | undefined): number | undefined => {
			if (scope === undefined) return undefined

			const id = this.sheetIds[scope]

			if (id === undefined) throw new EngineStaleError()

			return id
		}
		const extents = this.sheetExtents()
		// The blocks past MAX_RANGE_CELLS the names read, taken once every name passed.
		const blocks: [sheet: string, cols: number, spans: readonly RowSpan[]][] = []
		const block = (sheet: string, cols: number, spans: readonly RowSpan[]): void => {
			blocks.push([sheet, cols, spans])
		}

		// Every name checked before any changes, so a refusal leaves the engine as it was.
		for (const entry of named) {
			const expression = `=${entry.expression}`
			const scope = scopeId(entry.scope)
			const known = this.engine.getNamedExpression(entry.name, scope) !== undefined

			if (
				readsPastRangeCells(entry.expression, this.sheetNames, entry.scope, index => extents[index]) ||
				!this.engine.validateFormula(expression) ||
				!(known
					? this.engine.isItPossibleToChangeNamedExpression(entry.name, expression, scope)
					: this.engine.isItPossibleToAddNamedExpression(entry.name, expression, scope)) ||
				this.nameReadsPast(entry.expression, extents, entry.scope, extent => this.extentOf(extent), block)
			)
				throw new EngineStaleError()
		}

		for (const [sheet, cols, spans] of blocks) this.block(sheet, cols, spans)

		for (const entry of removed) scopeId(entry.scope)

		this.sheetsChanged = true

		const changes = yield* this.recordingSteps(
			() =>
				this.batched(() => {
					for (const entry of removed) {
						const scope = scopeId(entry.scope)

						this.definedNames.delete(keyOf(entry.name, entry.scope))

						if (this.engine.getNamedExpression(entry.name, scope) !== undefined)
							this.engine.removeNamedExpression(entry.name, scope)
					}

					for (const entry of named) {
						const scope = scopeId(entry.scope)
						const expression = `=${entry.expression}`

						this.definedNames.set(keyOf(entry.name, entry.scope), entry)

						if (this.engine.getNamedExpression(entry.name, scope) === undefined)
							this.engine.addNamedExpression(entry.name, expression, scope)
						else this.engine.changeNamedExpression(entry.name, expression, scope)
					}

					this.holdPairsCut()
				}),
			null
		)

		return [...changes.values()]
	}

	// Renames a sheet: every INDIRECT is calculated again, and what that changes returned.
	renameSheet(sheet: number, name: string): RecalculatedCell[] {
		return drain(this.renamingSheet(sheet, name))
	}

	// renameSheet, a part at a time between yields to `clock`.
	async renameSheetSliced(sheet: number, name: string, clock?: SliceClock): Promise<RecalculatedCell[]> {
		return await runSliced(this.renamingSheet(sheet, name), clock)
	}

	private *renamingSheet(sheet: number, name: string): Generator<void, RecalculatedCell[]> {
		const id = this.sheetIds[sheet]

		if (id !== undefined) {
			const was = this.engine.getSheetName(id) ?? ""
			const before = was.toUpperCase()
			const reach = this.reaches.get(before)
			const block = this.blocks.get(before)

			this.run(() => {
				this.engine.renameSheet(id, name)
			})

			for (const cells of this.spans.values())
				for (const [key, formula] of cells) cells.set(key, `=${renameSheetInFormula(formula.slice(1), was, name)}`)

			for (const [key, named] of this.definedNames) {
				const expression = renameSheetInFormula(named.expression, was, name)

				if (expression !== named.expression) this.definedNames.set(key, { ...named, expression })
			}

			// What a deletion cut and left read the new name too, so its undo still finds and restores them.
			for (const cut of this.cutNames)
				for (const [key, entry] of cut.names) {
					const before = renameSheetInFormula(entry.before.expression, was, name)

					cut.names.set(key, {
						before: before === entry.before.expression ? entry.before : { ...entry.before, expression: before },
						after: renameSheetInFormula(entry.after, was, name)
					})
				}

			this.whole.rename(before, name)
			this.sheetNames = this.sheetNames.map((known, index) => (index === sheet ? name : known))
			this.sheetsChanged = true

			if (reach !== undefined) {
				this.reaches.delete(before)
				this.reaches.set(name.toUpperCase(), reach)
			}

			if (block !== undefined) {
				this.blocks.delete(before)
				this.blocks.set(name.toUpperCase(), block)
			}

			return yield* this.sheetNamesChanged()
		}

		return []
	}

	// Whether writing these cells makes the sheet reach so far that a formula reading it to its last row or column, or
	// a block past MAX_RANGE_CELLS of it (blocksPast), would read past MAX_RANGE_CELLS, or its whole-column (whole-row)
	// references together past MAX_SHEET_READS at a jump (a cell written far below the cells they cover; growing as data
	// does is left alone): null when not, else the sheets (upper-case names) whose whole-column and whole-row references
	// are held for it.
	private outgrows(id: number, cells: readonly EngineCell[]): ReadonlySet<string> | null {
		const graph = this.engine.dependencyGraph

		if (this.blocks.size > 0) {
			const extent = this.whole.extent(graph, id)
			let rows = extent.height

			for (const cell of cells)
				if (cell.content !== null && cell.content !== undefined && cell.content !== "") rows = Math.max(rows, cell.row + 1)

			if (rows > extent.height && this.blocksPast(id, rows)) return new Set()
		}

		const group = this.whole.groupNames(graph, id)

		if (![...group].some(name => this.reaches.has(name))) return null

		const { width, height } = this.whole.extent(graph, id)
		const ends = this.whole.ends(graph, id)
		let rows = height
		let cols = width
		let coveredRows = ends.rows
		let coveredCols = ends.cols

		for (const cell of cells) {
			if (cell.content === null || cell.content === undefined || cell.content === "") continue

			rows = Math.max(rows, cell.row + 1)
			cols = Math.max(cols, cell.col + 1)

			const reads = this.whole.reads(id, cell.row, cell.col)

			if (reads.rows) coveredRows = Math.max(coveredRows, cell.row + 1)
			if (reads.cols) coveredCols = Math.max(coveredCols, cell.col + 1)
		}

		if (rows > height || cols > width) {
			const linked = this.whole.groupExtent(graph, id)

			if (this.readsPast(group, Math.max(linked.height, rows), Math.max(linked.width, cols))) return new Set()
		}

		if (coveredRows <= 2 * ends.rows && coveredCols <= 2 * ends.cols) return null

		const load = this.whole.load(graph, id)

		return (coveredRows > 2 * ends.rows && load.rows * coveredRows > MAX_SHEET_READS) ||
			(coveredCols > 2 * ends.cols && load.cols * coveredCols > MAX_SHEET_READS)
			? group
			: null
	}

	// Builds the engine again with these cells written, holding at the results they had the formulas that read past
	// MAX_RANGE_CELLS once the sheet reaches as far (and those reading a whole column or row of a `heavy` sheet), and
	// reports every formula cell whose value that changed, what the dynamic arrays spill and the cells written. Rare (a
	// cell written at the grid's far edge) and whole-workbook: the engine would otherwise read each of those ranges cell
	// by cell, past what memory holds.
	private rebuildWith(sheet: number, cells: readonly EngineCell[], heavy: ReadonlySet<string>): Map<string, RecalculatedCell> {
		const old = this.engine
		const names = this.sheetIds.map(id => old.getSheetName(id) ?? "")
		const contents = Object.create(null) as Record<string, RawCellContent[][]>

		for (const [cell, spill] of this.writtenSpills(this.sheetIds[sheet] ?? -1, cells))
			if (typeof cell.content === "string") spill.formula = cell.content

		// The engine writes formulas back with names that need quotes bare (2024!A1), which it cannot read again.
		const requote = names.some(sheetNameNeedsQuotes)
		const serialized = (content: RawCellContent): RawCellContent =>
			requote && typeof content === "string" && content.startsWith("=") ? `=${quoteSheetNames(content.slice(1))}` : content

		this.sheetIds.forEach((id, index) => {
			const rows = serializedSheet(old, id)

			contents[names[index] ?? ""] = requote ? rows.map(row => row.map(serialized)) : rows
		})

		const written = contents[names[sheet] ?? ""] ?? []

		for (const cell of cells) {
			while (written.length <= cell.row) written.push([])

			const row = written[cell.row] ?? []

			while (row.length < cell.col) row.push(null)

			row[cell.col] = this.contentOf(spanned(cell.content, this.sheetNames))
		}

		const extents: SheetExtent[] = names.map(name => {
			const rows = contents[name] ?? []

			return { name, height: rows.length, width: rows.reduce((width, row) => Math.max(width, row.length), 0) }
		})
		const fallbacks = new Map(cells.map(cell => [cellKey(cell.row, cell.col), cell.fallback]))
		const before = new Map<string, { address: SimpleCellAddress; value: unknown }>()
		const holds: SimpleCellAddress[] = []

		const hold = (
			row: RawCellContent[],
			col: number,
			address: SimpleCellAddress,
			own: boolean,
			was: unknown,
			reason: "sheet" | "range"
		): void => {
			const stored = own ? fallbacks.get(cellKey(address.row, col)) : rawValue(was)

			row[col] = this.holding(new HeldResult(stored ?? unreadableShows(reason)))
			holds.push(address)
		}
		// The formulas reading whole columns or rows, checked once every formula has linked the sheets it reads.
		const wholeCells: {
			row: RawCellContent[]
			col: number
			address: SimpleCellAddress
			own: boolean
			was: unknown
			reads: WholeRead[]
			spans: BlockSpan[]
		}[] = []
		const reads: WholeRead[] = []
		const pairs: BlockSpan[] = []
		const throughNames = this.named()

		this.reaches.clear()
		this.blocks.clear()

		names.forEach((name, index) => {
			const id = this.sheetIds[index] ?? 0

			;(contents[name] ?? []).forEach((row, rowIndex) => {
				row.forEach((value, col) => {
					if (typeof value !== "string" || !value.startsWith("=")) return

					const address = { sheet: id, row: rowIndex, col }
					const own = index === sheet && fallbacks.has(cellKey(rowIndex, col))
					const was: unknown = own ? undefined : this.cellValue(old, address)

					reads.length = 0
					pairs.length = 0

					const reason = unreadable(value, extents, index, {
						heavy,
						block: this.block,
						link: this.link,
						named: throughNames,
						deferred: reads,
						pairing: pairs
					})

					before.set(changeKey(address), { address, value: was })

					if (reason !== null) hold(row, col, address, own, was, reason)
					else if (reads.length > 0 || pairs.length > 0)
						wholeCells.push({ row, col, address, own, was, reads: [...reads], spans: [...pairs] })
				})
			})
		})

		const extentOf = this.linkedExtents(extents)

		// Smaller blocks are checked once every formula is read: one written here may give a block past MAX_RANGE_CELLS
		// that cuts them short.
		for (const cell of wholeCells)
			if (
				cell.spans.some(span => this.cut(span.sheet.name, span.first, span.last)) ||
				cell.reads.some(read => wholeReadsPast(read, extentOf))
			)
				hold(cell.row, cell.col, cell.address, cell.own, cell.was, "range")
			else reachAll(cell.reads, this.reach)

		this.newlyCut.length = 0

		const order = Object.keys(contents)
		const named = old.getAllNamedExpressionsSerialized().flatMap(entry => {
			const scope = entry.scope === undefined ? undefined : order.indexOf(old.getSheetName(entry.scope) ?? "")
			const expression = serialized(entry.expression)

			// A name reading a whole column or row past what the engine can read now: left out, as a build leaves it.
			if (
				typeof expression === "string" &&
				this.nameReadsPast(expression.replace(/^=/u, ""), extents, scope === undefined || scope < 0 ? undefined : scope, extentOf)
			)
				return []

			const { scope: _scope, ...global } = { ...entry, expression }

			return [scope === undefined || scope < 0 ? global : { ...global, scope }]
		})

		// The circles the old engine had: what the build finds again is no new one; what it held for being on one is
		// held still.
		const service = old.lazilyTransformingAstService
		// First, as it lets go of those deleted since.
		const circular = new Set(this.circleCells().map(cell => `${String(cell.sheet)},${String(cell.row)},${String(cell.col)}`))
		const heldAt = [...this.heldCircles].map(vertex =>
			(vertex as { getAddress(service: unknown): SimpleCellAddress }).getAddress(service)
		)
		const introduced = this.introduced

		this.cycled.clear()
		this.heldCircles.clear()
		// A circle's formulas go on from the old engine's values; the written ones start anew.
		this.seeds = address => {
			const id = this.sheetIds[this.building?.[address.sheet] ?? -1]
			const was = id === undefined ? undefined : before.get(changeKey({ sheet: id, row: address.row, col: address.col }))?.value
			const value = rawValue(was)

			return value === undefined ? undefined : heldInterpreterValue(value)
		}

		old.destroy()
		// What INDIRECT read was the old engine's (its sheet ids); the build records it again, and the SHEET readers.
		this.indirectReads.clear()
		this.sheetReaders.clear()
		this.sheetReadersKept = Infinity

		// The new engine numbers the sheets in the record's key order: the dynamic arrays under their new ids before it
		// calculates.
		const spills = [...this.spills.values()]

		this.spills.clear()

		for (const entry of spills) {
			const sheet = order.indexOf(names[this.sheetIds.indexOf(entry.address.sheet)] ?? "")

			if (sheet >= 0) this.spills.set(changeKey({ ...entry.address, sheet }), { ...entry, address: { ...entry.address, sheet } })
		}
		// While the new engine calculates, sheetIds still names the old ids.
		this.building = order.map(name => names.indexOf(name))

		try {
			this.inBuild = true
			this.engine = this.run(() => HyperFormula.buildFromSheets(contents, this.config, named))
		} finally {
			this.inBuild = false
			this.building = null
			this.sheetReadersKept = this.sheetReaders.size
		}

		const ids = names.map(name => this.engine.getSheetId(name) ?? -1)
		const remap = (address: SimpleCellAddress): SimpleCellAddress => ({
			...address,
			sheet: ids[this.sheetIds.indexOf(address.sheet)] ?? address.sheet
		})
		const spans = new Map(this.spans)

		this.spans.clear()
		this.sheetIds.forEach((previous, index) => {
			const cells = spans.get(previous)
			const next = ids[index]

			if (cells !== undefined && next !== undefined) this.spans.set(next, cells)
		})

		for (const cell of cells) {
			this.noteSpan(
				ids[sheet] ?? 0,
				cell.row,
				cell.col,
				givenAgain(cell.content, spanned(cell.content, this.sheetNames)) ? cell.content : null
			)
		}

		const holding = holds.map(remap)

		this.seeds = null

		for (const address of heldAt) this.heldCircle(remap(address))

		const changes = new Map<string, RecalculatedCell>()
		const report = (address: SimpleCellAddress, was: unknown, always: boolean): void => {
			const key = changeKey(address)

			// Told as it is now, with what an array spills.
			if (changes.has(key)) return

			const value: unknown = this.cellValue(this.engine, address)

			if (!always && exported(value) === exported(was) && value instanceof DetailedCellError === was instanceof DetailedCellError)
				return

			changes.set(key, {
				sheet: ids.indexOf(address.sheet),
				row: address.row,
				col: address.col,
				value: exported(value),
				...this.errorOf(value, address, id => ids.indexOf(id))
			})
		}

		const previous = [...before.values()].map(entry => ({ address: remap(entry.address), value: entry.value }))

		for (const registry of [this.totals, this.pivotCells]) {
			const held = new Map(registry)

			registry.clear()
			this.sheetIds.forEach((previous, index) => {
				const cells = held.get(previous)
				const next = ids[index]

				if (cells !== undefined && next !== undefined) registry.set(next, cells)
			})
		}
		spliceAll(this.sheetIds, 0, this.sheetIds.length, ids)

		for (const address of holding) this.heldBy(address)

		this.introduced =
			introduced || this.circleCells().some(cell => !circular.has(`${String(cell.sheet)},${String(cell.row)},${String(cell.col)}`))

		for (const cell of cells)
			this.noteTotal(ids[sheet] ?? 0, cell.row, cell.col, cell.content instanceof HeldResult ? null : cell.content)

		this.snapshotSpills()
		this.followDynamic(changes, true)

		for (const entry of previous) report(entry.address, entry.value, false)
		for (const cell of cells) report({ sheet: ids[sheet] ?? 0, row: cell.row, col: cell.col }, undefined, true)

		return changes
	}

	// Whether a formula typed at `row`, `col` of a sheet is a dynamic array: `formula` its text as the engine takes one
	// (ARRAYFORMULA(...)), `ranged` whether a range or a name of one stands in it, `ordinary` its text as an ordinary
	// formula. One giving more than one value is, and one with a range where a function is lifted over an array inside
	// it (SUM(LEN(A1:A3)); support.microsoft.com "Dynamic array formulas and spilled array behavior"). Any other one
	// only where an ordinary formula reads fewer of its arrays and shows another value, or shows the same with blank cells
	// among them, which it would no longer once they are filled: SUMPRODUCT, LOOKUP and AGGREGATE read them all there too,
	// SUM does not. A reference whose size it calculates (severalCells) counts as several cells for both, though it is one
	// or none by now. Sorts and tables refuse a dynamic array of more than one cell.
	givesArray(sheet: number, formula: string, ranged = true, ordinary: () => string | null = () => null, row = 0, col = 0): boolean {
		const id = this.sheetIds[sheet]

		if (id === undefined || (this.deferred !== null && !this.deferred.manual)) return false

		const given = spanned(formula, this.sheetNames)

		// What set() would hold is not calculated here either: the engine reads a block's every address.
		if (
			(formula.includes(":") || formula.includes("!")) &&
			unreadable(given, this.sheetExtents(), sheet, {
				named: this.named(),
				cut: this.cut,
				extentOf: extent => this.extentOf(extent)
			}) !== null
		)
			return false

		const calculated = (made: boolean) => this.unwritten(() => trackLifts(() => this.engine.calculateFormula(given, id), made))
		const address = { sheet: id, row, col }
		const there = ({ ast, dependencies }: ParsedFormula, read = ast) =>
			this.unwritten(() => trackLifts(() => this.calculateAt(read, address, dependencies)))

		try {
			const { value, lifts } = calculated(true)

			if (Array.isArray(value)) return true
			if (ranged && lifts.functions > 0 && (lifts.made === 0 || calculated(false).lifts.functions > 0)) return true

			const array = this.parsedAt(given, address)
			const several = this.severalAt(array, address)

			if (lifts.arrayOnly === 0 && several === null) return false

			const single = ordinary()
			const one = single === null ? null : this.parsedAt(spanned(single, this.sheetNames), address)

			return steadily(() => {
				if (one !== null && lifts.arrayOnly > 0) {
					const all = there(array)
					const first = there(one)

					if (!sameResult(all.value, first.value) || (all.lifts.blank && first.lifts.arrays < all.lifts.arrays)) return true
				}

				if (several === null) return false

				const all = there(array, several)

				return (
					Array.isArray(all.value) ||
					(one !== null && there(one, this.severalAt(one, address) ?? one.ast).lifts.arrays < all.lifts.arrays)
				)
			})
		} catch {
			return false
		}
	}

	// A formula's syntax with the references whose size it calculates made several cells, its defined names' too; null for
	// one with none.
	private severalAt({ ast }: ParsedFormula, { sheet }: SimpleCellAddress): PluginAst | null {
		const { namedExpressions, addressMapping, lazilyTransformingAstService: service } = this.engine.dependencyGraph

		return severalCells(ast, name => {
			const expression = namedExpressions.nearestNamedExpression(name, sheet)
			const vertex = expression === undefined ? undefined : addressMapping.getCell(expression.address)

			return vertex === undefined || formulaAddress(vertex, service) === null
				? undefined
				: (vertex as unknown as NameVertex).getFormula(service)
		})
	}

	// A formula's syntax standing in a cell; calculateFormula reads one as if in A1.
	private parsedAt(formula: string, address: SimpleCellAddress): ParsedFormula {
		const { _parser } = this.engine as unknown as {
			readonly _parser: { parse(text: string, address: SimpleCellAddress): ParsedFormula & { readonly errors: readonly unknown[] } }
		}
		const parsed = _parser.parse(formula, address)

		if (parsed.errors.length > 0) throw new Error("spreadsheet: no formula")

		return parsed
	}

	// calculateFormula for a formula standing in a cell, for the row and column it reads there.
	private calculateAt(ast: PluginAst, address: SimpleCellAddress, dependencies: unknown): unknown {
		const { _exporter, evaluator } = this.engine as unknown as {
			readonly _exporter: { exportScalarOrRange(value: unknown): unknown }
			readonly evaluator: { runAndForget(ast: PluginAst, address: SimpleCellAddress, dependencies: unknown): unknown }
		}

		return _exporter.exportScalarOrRange(evaluator.runAndForget(ast, address, dependencies))
	}

	// A formula's value on a sheet (as givesArray takes it), written to no cell: an array's first value with its size.
	// "busy" while evaluation is held; null where the engine cannot calculate it.
	preview(
		sheet: number,
		formula: string
	): { value: RecalculatedCell["value"]; error: boolean; rows: number; cols: number } | "busy" | null {
		const id = this.sheetIds[sheet]

		if (id === undefined) return null
		if (this.deferred !== null && !this.deferred.manual) return "busy"

		const given = spanned(formula, this.sheetNames)

		if (
			(formula.includes(":") || formula.includes("!")) &&
			unreadable(given, this.sheetExtents(), sheet, {
				named: this.named(),
				cut: this.cut,
				extentOf: extent => this.extentOf(extent)
			}) !== null
		)
			return null

		try {
			const value = this.unwritten(() => this.engine.calculateFormula(given, id))
			const rows = Array.isArray(value) ? value.length : 1
			const cols = Array.isArray(value) ? (value[0]?.length ?? 0) : 1
			const first: unknown = Array.isArray(value) ? value[0]?.[0] : value
			const shown = typeof first === "number" ? heldNumber(first) : first

			return { value: exported(shown), error: shown instanceof DetailedCellError, rows, cols }
		} catch {
			return null
		}
	}

	// A formula's values on a sheet (as givesArray takes it, its references read from A1), written to no cell, row by
	// row: what conditional formats and data validations calculate with the workbook's functions (cf/engine.ts). "busy"
	// and null as preview gives them.
	calculate(sheet: number, formula: string): CalculatedValues | "busy" | null {
		const id = this.sheetIds[sheet]

		if (id === undefined) return null
		if (this.deferred !== null && !this.deferred.manual) return "busy"

		const given = spanned(formula, this.sheetNames)

		if (
			(formula.includes(":") || formula.includes("!")) &&
			unreadable(given, this.sheetExtents(), sheet, {
				named: this.named(),
				cut: this.cut,
				extentOf: extent => this.extentOf(extent)
			}) !== null
		)
			return null

		let value: unknown

		try {
			value = this.unwritten(() => this.engine.calculateFormula(given, id))
		} catch {
			return null
		}

		const rows: readonly unknown[][] = Array.isArray(value) ? (value as unknown[][]) : [[value]]
		const cols = rows[0]?.length ?? 0
		const values: CalculatedValue[] = []

		for (const row of rows)
			for (let col = 0; col < cols; col++) {
				const held: unknown = row[col]
				const shown = typeof held === "number" ? heldNumber(held) : held

				values.push(shown instanceof DetailedCellError ? { error: String(exported(shown)) } : exported(shown))
			}

		return { rows: rows.length, cols, values }
	}

	// The engine's sheets as far as they hold anything, by grid sheet index.
	private sheetExtents(): SheetExtent[] {
		const graph = this.engine.dependencyGraph

		return this.sheetIds.map(sheetId => ({ name: this.engine.getSheetName(sheetId) ?? "", ...this.whole.extent(graph, sheetId) }))
	}

	// A sheet's extent as its whole ranges read it now: the most of the sheets linked with it (wholeRanges.ts).
	private extentOf(extent: SheetExtent): Extent {
		const id = this.engine.getSheetId(extent.name)

		return id === undefined ? extent : this.whole.groupExtent(this.engine.dependencyGraph, id)
	}

	// Whether a value is an error, and the cell it comes from where that is another one (the engine names the cell
	// whose formula failed first: a propagated error keeps it).
	private errorOf(
		value: unknown,
		at: SimpleCellAddress,
		index: (id: number) => number
	): Pick<RecalculatedCell, "error" | "root" | "unknown"> {
		if (!(value instanceof DetailedCellError)) return {}

		const fn = UNKNOWN_FUNCTION.exec(value.message)?.[1]
		const name = UNKNOWN_NAME.exec(value.message)?.[1]
		const unknown =
			fn !== undefined ? { kind: "function" as const, name: fn } : name !== undefined ? { kind: "name" as const, name } : undefined
		const root = value.address === undefined ? undefined : this.engine.simpleCellAddressFromString(value.address, at.sheet)
		const sheet = root === undefined ? -1 : index(root.sheet)
		const own = root === undefined || (root.sheet === at.sheet && root.row === at.row && root.col === at.col)

		return {
			error: true,
			...(unknown !== undefined && { unknown }),
			...(!own && root !== undefined && sheet >= 0 && { root: { sheet, row: root.row, col: root.col } })
		}
	}

	// Goal Seek on a sheet (grid index): the value of the input cell for which the formula cell gives `target`, found
	// without writing anything (functions/table.ts FILEN.GOALSEEK); `found` false gives the input that came nearest.
	// "busy" while evaluation is held; null where the engine cannot calculate it (no result for any input tried, the
	// cells between them on a circle).
	goalSeek(
		sheet: number,
		formula: { readonly row: number; readonly col: number },
		target: number,
		input: { readonly row: number; readonly col: number }
	): { readonly found: boolean; readonly input: number; readonly result: number } | "busy" | null {
		const id = this.sheetIds[sheet]

		if (id === undefined || !Number.isFinite(target)) return null
		if (this.deferred !== null && !this.deferred.manual) return "busy"

		let value: unknown

		try {
			value = this.unwritten(() =>
				this.engine.calculateFormula(
					`=${GOAL_SEEK_FUNCTION}(${cellName(formula.row, formula.col)},(${String(target)}),${cellName(input.row, input.col)})`,
					id
				)
			)
		} catch {
			return null
		}

		const row = Array.isArray(value) ? (value[0] as unknown[] | undefined) : undefined
		const [found, at, result] = row ?? []

		return typeof found === "number" && typeof at === "number" && typeof result === "number"
			? { found: found === 1, input: at, result }
			: null
	}

	// A cell's value, and whether it is an error.
	result(sheet: number, row: number, col: number): Pick<RecalculatedCell, "value" | "error" | "root" | "unknown"> {
		const id = this.sheetIds[sheet]

		if (id === undefined) return { value: null }

		const address = { sheet: id, row, col }
		const value: unknown = this.cellValue(this.engine, address)

		return { value: exported(value), ...this.errorOf(value, address, at => this.sheetIndex(at)) }
	}

	// The cells whose formulas read `cells` (grid sheet index), directly or through others, `cells` left out.
	dependents(cells: readonly { readonly sheet: number; readonly row: number; readonly col: number }[]): {
		sheet: number
		row: number
		col: number
	}[] {
		const seen = new Set<string>()
		const queue: ReturnType<HyperFormula["getCellDependents"]> = []
		const found: { sheet: number; row: number; col: number }[] = []

		for (const cell of cells) {
			const id = this.sheetIds[cell.sheet]

			if (id === undefined) continue

			const address = { sheet: id, row: cell.row, col: cell.col }

			seen.add(changeKey(address))
			queue.push(address)
		}

		for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
			let next: ReturnType<HyperFormula["getCellDependents"]>

			try {
				next = this.engine.getCellDependents(at)
			} catch {
				// A named expression's vertex (no sheet of its own) has no address to ask about.
				continue
			}

			for (const dependent of next) {
				const range = "start" in dependent
				const key = range ? `${changeKey(dependent.start)}:${changeKey(dependent.end)}` : changeKey(dependent)

				if (seen.has(key)) continue

				seen.add(key)
				queue.push(dependent)

				if (range) continue

				const sheet = this.sheetIndex(dependent.sheet)

				if (sheet >= 0) found.push({ sheet, row: dependent.row, col: dependent.col })
			}
		}

		return found
	}

	// dependents, with the formulas that read `cells` or those through a reference made as they calculate (INDIRECT,
	// OFFSET, CELL, …: the reads their last calculation recorded, no edge of the graph), and what reads those in turn.
	readers(cells: readonly { readonly sheet: number; readonly row: number; readonly col: number }[]): {
		sheet: number
		row: number
		col: number
	}[] {
		const found = this.dependents(cells)

		if (this.indirectReads.size === 0) return found

		const reached = new Set<string>()

		for (const cell of cells) reached.add(`${String(cell.sheet)},${String(cell.row)},${String(cell.col)}`)
		for (const cell of found) reached.add(`${String(cell.sheet)},${String(cell.row)},${String(cell.col)}`)

		const graph = this.engine.dependencyGraph
		const remaining = new Set(this.indirectReads.values())
		let fresh: readonly { readonly sheet: number; readonly row: number; readonly col: number }[] = [...cells, ...found]

		while (fresh.length > 0 && remaining.size > 0) {
			// The new cells by engine sheet id.
			const bySheet = new Map<number, { row: number; col: number }[]>()

			for (const cell of fresh) {
				const id = this.sheetIds[cell.sheet]

				if (id === undefined) continue

				let list = bySheet.get(id)

				if (list === undefined) {
					list = []
					bySheet.set(id, list)
				}

				list.push(cell)
			}

			const seeds: { sheet: number; row: number; col: number }[] = []

			for (const entry of remaining) {
				const vertex = graph.addressMapping.getCell(entry.address)

				// Written over or moved: what is there now has recorded no reads yet.
				if (vertex === undefined || (entry.vertex !== null && vertex !== entry.vertex)) {
					remaining.delete(entry)

					continue
				}

				const reads = entry.reads.some(read =>
					(bySheet.get(read.sheet) ?? []).some(
						cell => cell.row >= read.startRow && cell.row <= read.endRow && cell.col >= read.startCol && cell.col <= read.endCol
					)
				)

				if (!reads) continue

				remaining.delete(entry)

				const sheet = this.sheetIndex(entry.address.sheet)
				const key = `${String(sheet)},${String(entry.address.row)},${String(entry.address.col)}`

				if (sheet < 0 || reached.has(key)) continue

				reached.add(key)

				const cell = { sheet, row: entry.address.row, col: entry.address.col }

				found.push(cell)
				seeds.push(cell)
			}

			const next: { sheet: number; row: number; col: number }[] = [...seeds]

			for (const cell of seeds.length === 0 ? [] : this.dependents(seeds)) {
				const key = `${String(cell.sheet)},${String(cell.row)},${String(cell.col)}`

				if (reached.has(key)) continue

				reached.add(key)
				found.push(cell)
				next.push(cell)
			}

			fresh = next
		}

		return found
	}

	// What a cell's formula reads directly (Trace Precedents): cells and ranges by grid sheet index, a range as its
	// corners. Named expressions (sheet -1 in the engine) are left out; a cell without a formula reads nothing.
	precedents(sheet: number, row: number, col: number): EngineTraceArea[] {
		const id = this.sheetIds[sheet]

		if (id === undefined) return []

		let found: ReturnType<HyperFormula["getCellPrecedents"]>

		try {
			found = this.engine.getCellPrecedents({ sheet: id, row, col })
		} catch {
			return []
		}

		const areas: EngineTraceArea[] = []

		for (const precedent of found) {
			const start = "start" in precedent ? precedent.start : precedent
			const end = "start" in precedent ? precedent.end : precedent
			const index = start.sheet < 0 ? -1 : this.sheetIndex(start.sheet)

			if (index >= 0) areas.push({ sheet: index, startRow: start.row, startCol: start.col, endRow: end.row, endCol: end.col })
		}

		return areas
	}

	// The formula cells that read a cell directly, also through a range holding it (Trace Dependents), by grid sheet
	// index: one level, not what reads those.
	directDependents(sheet: number, row: number, col: number): { sheet: number; row: number; col: number }[] {
		const id = this.sheetIds[sheet]

		if (id === undefined) return []

		const seen = new Set<string>()
		const queue: ReturnType<HyperFormula["getCellDependents"]> = [{ sheet: id, row, col }]
		const found: { sheet: number; row: number; col: number }[] = []

		seen.add(changeKey({ sheet: id, row, col }))

		for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
			let next: ReturnType<HyperFormula["getCellDependents"]>

			try {
				next = this.engine.getCellDependents(at)
			} catch {
				continue
			}

			for (const dependent of next) {
				const range = "start" in dependent
				const key = range ? `${changeKey(dependent.start)}:${changeKey(dependent.end)}` : changeKey(dependent)

				if (seen.has(key)) continue

				seen.add(key)

				// A range holding the cell: the formulas reading the range read the cell.
				if (range) {
					queue.push(dependent)

					continue
				}

				const index = this.sheetIndex(dependent.sheet)

				if (index >= 0) found.push({ sheet: index, row: dependent.row, col: dependent.col })
			}
		}

		return found
	}

	destroy(): void {
		this.engine.destroy()
		forgetLast()
		this.sheetReaders.clear()
		this.sheetReadersKept = 0
	}
}
