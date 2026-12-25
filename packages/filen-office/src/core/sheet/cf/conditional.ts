import { appendAll } from "../../arrays"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetId, type SheetRange } from "../protocol"
import { cellName } from "../refs/cellRef"
import type { XlsxBorderEdge, XlsxColor, XlsxDxf, XlsxFont } from "../../xlsx/model/types"
import { FormulaEvaluator, formulaSheets, ruleTruth, type FormulaHost } from "./formula/evaluate"
import { FUNCTIONS } from "./formula/functions"
import { parseFormula, type AreaRef, type FormulaNode, type ParsedFormula } from "./formula/syntax"
import { FormulaError, Unsupported, compareNumbers, compareValues, equalValues, type Scalar } from "./formula/values"
import { CfBarFlag, iconCount, iconSetIndex } from "./layers"
import { RangeIndex, intersects } from "./ranges"
import type { CfBlock, CfRule, Cfvo } from "./rules"
import { RangeStatistics, type RangeTotals, valueKey } from "./statistics"

// Conditional formats evaluated for cells, as Excel applies them (support.microsoft.com, "Use conditional formatting
// to highlight information"; ECMA-376 Part 1 §18.3.1.10): every rule whose condition holds applies, the lower
// priority number first winning each property, until a rule with stopIfTrue holds. Statistics over a rule's range
// (top 10, average, duplicates, the scales' minimum and maximum) are kept per band of rows, and an edit reads again
// only the bands it touched (statistics.ts). An OpenDocument sheet's are applied as LibreOffice does (firstMatch).

// What the rules that hold give one cell.
export interface CfLook {
	font: XlsxFont | null
	fill: { readonly kind: "solid"; readonly rgb: number } | { readonly kind: "dxf"; readonly fill: NonNullable<XlsxDxf["fill"]> } | null
	top: XlsxBorderEdge | null
	bottom: XlsxBorderEdge | null
	left: XlsxBorderEdge | null
	right: XlsxBorderEdge | null
	numFmt: string | null
	bar: CfBarLook | null
	icon: { readonly set: number; readonly icon: number } | null
	hideValue: boolean
}

export interface CfBarLook {
	readonly start: number
	readonly end: number
	readonly axis: number
	readonly fill: number
	readonly border: number
	readonly axisColor: number
	readonly flags: number
}

type ColorOf = (color: XlsxColor | null) => number

// What a colour scale, a data bar or an icon set takes from its rule and its range's statistics, the same for every cell
// it covers: worked out once per rule in a pass (SheetConditionalFormats.pass), so a tile's cells allocate and resolve
// nothing of it each. null: the rule applies to no cell (a threshold that is no number, a scale without enough points).
type Resolved =
	| { readonly kind: "colorScale"; readonly points: readonly number[]; readonly colors: readonly number[] }
	| {
			readonly kind: "dataBar"
			readonly low: number
			readonly high: number
			readonly fill: number
			readonly negativeFill: number
			readonly border: number
			readonly negativeBorder: number
			readonly axisColor: number
	  }
	// Each icon's threshold by its index (NaN: none, the icon skipped; the first is never read).
	| { readonly kind: "iconSet"; readonly count: number; readonly thresholds: readonly number[] }
	| null

// The formulas Excel writes for the rules that test text, blanks, errors and dates, for the rule's first cell
// (written when the file has none).
export function impliedFormula(rule: Pick<CfRule, "type" | "text" | "timePeriod">, cell: string): string | null {
	const text = `"${(rule.text ?? "").replace(/"/gu, '""')}"`

	switch (rule.type) {
		case "containsText":
			return `NOT(ISERROR(SEARCH(${text},${cell})))`
		case "notContainsText":
			return `ISERROR(SEARCH(${text},${cell}))`
		case "beginsWith":
			return `LEFT(${cell},LEN(${text}))=${text}`
		case "endsWith":
			return `RIGHT(${cell},LEN(${text}))=${text}`
		case "containsBlanks":
			return `LEN(TRIM(${cell}))=0`
		case "notContainsBlanks":
			return `LEN(TRIM(${cell}))>0`
		case "containsErrors":
			return `ISERROR(${cell})`
		case "notContainsErrors":
			return `NOT(ISERROR(${cell}))`
		case "timePeriod":
			switch (rule.timePeriod) {
				case "today":
					return `FLOOR(${cell},1)=TODAY()`
				case "yesterday":
					return `FLOOR(${cell},1)=TODAY()-1`
				case "tomorrow":
					return `FLOOR(${cell},1)=TODAY()+1`
				case "last7Days":
					return `AND(TODAY()-FLOOR(${cell},1)<=6,FLOOR(${cell},1)<=TODAY())`
				case "thisWeek":
					return `AND(TODAY()-ROUNDDOWN(${cell},0)<=WEEKDAY(TODAY())-1,ROUNDDOWN(${cell},0)-TODAY()<=7-WEEKDAY(TODAY()))`
				case "lastWeek":
					return `AND(TODAY()-ROUNDDOWN(${cell},0)>=(WEEKDAY(TODAY())),TODAY()-ROUNDDOWN(${cell},0)<(WEEKDAY(TODAY())+7))`
				case "nextWeek":
					return `AND(ROUNDDOWN(${cell},0)-TODAY()>(7-WEEKDAY(TODAY())),ROUNDDOWN(${cell},0)-TODAY()<(15-WEEKDAY(TODAY())))`
				case "thisMonth":
					return `AND(MONTH(${cell})=MONTH(TODAY()),YEAR(${cell})=YEAR(TODAY()))`
				case "lastMonth":
					return `AND(MONTH(${cell})=MONTH(EDATE(TODAY(),0-1)),YEAR(${cell})=YEAR(EDATE(TODAY(),0-1)))`
				case "nextMonth":
					return `AND(MONTH(${cell})=MONTH(EDATE(TODAY(),0+1)),YEAR(${cell})=YEAR(EDATE(TODAY(),0+1)))`
				default:
					return null
			}
		default:
			return null
	}
}

const FORMULA_TYPES: ReadonlySet<string> = new Set([
	"expression",
	"containsText",
	"notContainsText",
	"beginsWith",
	"endsWith",
	"containsBlanks",
	"notContainsBlanks",
	"containsErrors",
	"notContainsErrors",
	"timePeriod"
])

// Rules showing where a value lies in its range; the others give a style where they hold.
const SCALED_TYPES: ReadonlySet<string> = new Set(["colorScale", "dataBar", "iconSet"])

const STATISTIC_TYPES: ReadonlySet<string> = new Set(["top10", "aboveAverage", "uniqueValues", "duplicateValues", ...SCALED_TYPES])

// Bands of a rule's statistics read at once when asked for; more are read later, sliced.
const SYNC_BANDS = 2

// Ranges a change adds for a rule's cells: its parts, or the rectangle around them when there are many.
const ADDED_PARTS = 64

function addedRanges(index: RangeIndex): readonly SheetRange[] {
	return index.ranges.length <= ADDED_PARTS ? index.ranges : [index.bounds]
}

// What a rule might set that a rule over it could not be calculated for: left undecided below it.
interface Undecided {
	readonly font: Set<string>
	fill: boolean
	top: boolean
	bottom: boolean
	left: boolean
	right: boolean
	numFmt: boolean
	bar: boolean
	icon: boolean
}

// The areas a formula's references reach when it is evaluated for every cell of `ranges` (null: anywhere, for a
// name or a reference made at run time).
function reach(
	node: FormulaNode,
	anchorRow: number,
	anchorCol: number,
	ranges: readonly SheetRange[],
	out: { sheet: string | null; range: SheetRange }[]
): boolean {
	switch (node.kind) {
		case "area":
			for (const range of ranges) out.push({ sheet: node.ref.sheet, range: moved(node.ref, anchorRow, anchorCol, range) })

			return true
		case "name":
			return false
		case "call":
			// A spill range (ANCHORARRAY) reaches as far as its array spills now.
			if (node.name === "INDIRECT" || node.name === "OFFSET" || node.name === "ANCHORARRAY") return false

			return node.args.every(arg => reach(arg, anchorRow, anchorCol, ranges, out))
		case "unary":
		case "percent":
			return reach(node.operand, anchorRow, anchorCol, ranges, out)
		case "binary":
			return reach(node.left, anchorRow, anchorCol, ranges, out) && reach(node.right, anchorRow, anchorCol, ranges, out)
		default:
			return true
	}
}

function moved(ref: AreaRef, anchorRow: number, anchorCol: number, range: SheetRange): SheetRange {
	const span = (start: number, end: number, abs: boolean, from: number, to: number, max: number): [number, number] => {
		if (abs) return [start, end]

		const low = start + from
		const high = end + to

		return low < 0 || high >= max ? [0, max - 1] : [low, high]
	}
	const [r1] = span(ref.startRow, ref.startRow, ref.startRowAbs, range.startRow - anchorRow, range.endRow - anchorRow, SHEET_MAX_ROWS)
	const [, r2] = span(ref.endRow, ref.endRow, ref.endRowAbs, range.startRow - anchorRow, range.endRow - anchorRow, SHEET_MAX_ROWS)
	const [c1] = span(ref.startCol, ref.startCol, ref.startColAbs, range.startCol - anchorCol, range.endCol - anchorCol, SHEET_MAX_COLS)
	const [, c2] = span(ref.endCol, ref.endCol, ref.endColAbs, range.startCol - anchorCol, range.endCol - anchorCol, SHEET_MAX_COLS)

	return { startRow: Math.min(r1, r2), startCol: Math.min(c1, c2), endRow: Math.max(r1, r2), endCol: Math.max(c1, c2) }
}

// The rows a per-cell formula reads relative to the cell evaluated (from row + low to row + high) on a sheet (null:
// the rule's own).
interface RowReach {
	readonly sheet: string | null
	readonly low: number
	readonly high: number
}

// Calls whose result is not told by the rows they read: they read where their arguments point, or are random.
const UNREACHED_CALLS: ReadonlySet<string> = new Set(["INDIRECT", "OFFSET", "ANCHORARRAY", "RAND", "RANDBETWEEN", "RANDARRAY"])

// Collects into `out` what `node` reads relative to the cell's row; false when its result may depend on the cell's
// row otherwise (ROW(), a name, a reference ROW() reads the position of, a range growing with the row, a call this
// evaluator lacks).
function rowReach(node: FormulaNode, anchorRow: number, positional: boolean, out: RowReach[]): boolean {
	switch (node.kind) {
		case "area": {
			const ref = node.ref

			if (ref.startRowAbs && ref.endRowAbs) return true
			if (positional || ref.startRowAbs !== ref.endRowAbs) return false

			out.push({ sheet: ref.sheet, low: ref.startRow - anchorRow, high: ref.endRow - anchorRow })

			return true
		}
		case "name":
			return false
		case "call": {
			// A call the workbook's engine calculates may read the cell's position (CELL("row",A1)).
			if (UNREACHED_CALLS.has(node.name) || !FUNCTIONS.has(node.name)) return false

			const row = node.name === "ROW"

			if (row && node.args.length === 0) return false

			return node.args.every(arg => rowReach(arg, anchorRow, positional || row, out))
		}
		case "unary":
		case "percent":
			return rowReach(node.operand, anchorRow, positional, out)
		case "binary": {
			if (node.op !== ":") return rowReach(node.left, anchorRow, positional, out) && rowReach(node.right, anchorRow, positional, out)

			// A range between two references spans what lies between them: both moving with the row (one fixed end
			// grows it), on one sheet.
			const ends: RowReach[] = []

			if (!rowReach(node.left, anchorRow, positional, ends) || !rowReach(node.right, anchorRow, positional, ends)) return false
			if (ends.length === 0) return true
			if (fixedRows(node.left) || fixedRows(node.right) || ends.some(end => end.sheet !== (ends[0] as RowReach).sheet)) return false

			out.push({
				sheet: (ends[0] as RowReach).sheet,
				low: Math.min(...ends.map(end => end.low)),
				high: Math.max(...ends.map(end => end.high))
			})

			return true
		}
		default:
			return true
	}
}

// Whether `node` holds a reference that does not move with the row.
function fixedRows(node: FormulaNode): boolean {
	switch (node.kind) {
		case "area":
			return node.ref.startRowAbs || node.ref.endRowAbs
		case "call":
			return node.args.some(fixedRows)
		case "unary":
		case "percent":
			return fixedRows(node.operand)
		case "binary":
			return fixedRows(node.left) || fixedRows(node.right)
		default:
			return false
	}
}

// Whether a cfvo's value is calculated: a formula's, and a num's, percent's or percentile's that is no plain number (a
// reference, §18.3.1.11 @val).
function holdsFormula(cfvo: Cfvo): cfvo is Cfvo & { readonly value: string } {
	if (cfvo.value === null) return false

	switch (cfvo.type) {
		case "formula":
			return true
		case "num":
		case "percent":
		case "percentile":
			return Number.isNaN(Number(cfvo.value))
		default:
			return false
	}
}

class PreparedRule {
	readonly rule: CfRule
	readonly block: CfBlock
	readonly anchorRow: number
	readonly anchorCol: number
	readonly order: number
	readonly bounds: SheetRange
	// Its ranges by position (shared by the rules of a block).
	readonly index: RangeIndex
	// The rule's formulas as written (or implied), and read once; an Unsupported one is calculated by the workbook's
	// engine (FormulaHost.calculate), the rule unapplied where that cannot calculate it either.
	readonly texts: readonly string[]
	readonly formulas: readonly (ParsedFormula | Unsupported)[]
	// The index into `formulas` of each cfvo whose value is one.
	private readonly cfvoFormulas = new Map<Cfvo, number>()
	// Where the formulas read, by upper-case sheet name ("": the rule's own), or null when that is not known ahead.
	readonly reads: ReadonlyMap<string, RangeIndex> | null
	// The rule's ranges as a key: rules over the same cells share their statistics.
	readonly rangesKey: string
	// Formulas that read nothing relative, evaluated once.
	constants: (Scalar | undefined)[] = []
	// The scale, bar or icon thresholds and colours of the pass numbered `resolvedPass` (SheetConditionalFormats.resolved),
	// or the Unsupported formula it could not be calculated for.
	resolved: Resolved | Unsupported = null
	resolvedPass = 0

	constructor(rule: CfRule, block: CfBlock, order: number, index: RangeIndex, rangesKey: string) {
		this.rule = rule
		this.block = block
		this.order = order
		this.index = index
		this.rangesKey = rangesKey
		this.bounds = index.bounds
		// Formulas are written for the top-left cell of the rectangle around the ranges (every multi-range rule of the
		// corpus whose formulas say so, 66 of 66; LibreOffice reads them so), not the first range's.
		this.anchorRow = this.bounds.startRow
		this.anchorCol = this.bounds.startCol

		const texts = [...rule.formulas]

		if (FORMULA_TYPES.has(rule.type) && texts.length === 0) {
			const implied = impliedFormula(rule, cellName(this.anchorRow, this.anchorCol))

			if (implied !== null) texts.push(implied)
		}

		for (const cfvo of [
			...(rule.colorScale?.cfvos ?? []),
			...(rule.dataBar === null ? [] : [rule.dataBar.min, rule.dataBar.max]),
			...(rule.iconSet?.cfvos ?? [])
		])
			if (holdsFormula(cfvo)) {
				this.cfvoFormulas.set(cfvo, texts.length)
				texts.push(cfvo.value)
			}

		this.texts = texts
		this.formulas = texts.map(text => {
			try {
				return parseFormula(text)
			} catch (error) {
				if (error instanceof Unsupported) return error

				throw error
			}
		})

		const reads: { sheet: string | null; range: SheetRange }[] = []
		let known = true
		// Over many ranges, what the rectangle around them reaches (more than the ranges do, which only repaints more):
		// one area per reference, not one per range and reference.
		const over = block.ranges.length <= ADDED_PARTS ? block.ranges : [this.bounds]

		// What a formula read only by the engine reaches is not known here.
		for (const formula of this.formulas)
			known = !(formula instanceof Unsupported) && reach(formula.root, this.anchorRow, this.anchorCol, over, reads) && known

		if (!known) {
			this.reads = null

			return
		}

		const bySheet = new Map<string, SheetRange[]>()

		for (const read of reads) {
			const sheet = read.sheet?.toUpperCase() ?? ""
			const list = bySheet.get(sheet)

			if (list === undefined) bySheet.set(sheet, [read.range])
			else list.push(read.range)
		}

		this.reads = new Map([...bySheet].map(([sheet, ranges]) => [sheet, new RangeIndex(ranges)]))
	}

	// The index of a cfvo's formula among the rule's parsed formulas, -1 for one holding none.
	cfvoFormula(cfvo: Cfvo): number {
		return this.cfvoFormulas.get(cfvo) ?? -1
	}

	private reachesRead = false
	private reaches: readonly RowReach[] | null = null

	// What the formulas evaluated per cell read relative to the cell's row, once asked; null when a cell's result may
	// depend on its row otherwise (or the workbook's engine calculates a formula). A scale, bar or icon set evaluates
	// none per cell.
	rowReaches(): readonly RowReach[] | null {
		if (this.reachesRead) return this.reaches

		this.reachesRead = true

		const type = this.rule.type

		if (type !== "cellIs" && !FORMULA_TYPES.has(type)) {
			this.reaches = []

			return this.reaches
		}

		const out: RowReach[] = []

		for (const formula of this.formulas)
			if (formula instanceof Unsupported || !rowReach(formula.root, this.anchorRow, false, out)) return null

		this.reaches = out

		return out
	}
}

function lerp(a: number, b: number, t: number): number {
	const channel = (shift: number): number => Math.round(((a >> shift) & 0xff) + (((b >> shift) & 0xff) - ((a >> shift) & 0xff)) * t)

	return (channel(16) << 16) | (channel(8) << 8) | channel(0)
}

export class SheetConditionalFormats {
	readonly sheet: SheetId
	readonly rules: readonly PreparedRule[]
	private readonly evaluator: FormulaEvaluator
	private readonly host: FormulaHost
	// Of the rules naming a style only the first that holds on a cell applies, over all its formats and even where that
	// style sets nothing; one naming none is passed over; colour scales, data bars and icon sets apply beside it, a
	// scale's colour over its fill (LibreOffice).
	private readonly firstMatch: boolean
	// Statistics by ranges key: rules over the same cells share them.
	private readonly statistics = new Map<string, RangeStatistics>()
	// warm() is under way: rules waiting for their statistics are left out of tiles until it is done.
	warming = false
	// Reads statistics later, sliced, and patches the rules' tiles once they are read (null: read them at once). Set
	// by the tile builder for the session it builds in.
	later: ((statistics: RangeStatistics, ranges: readonly SheetRange[]) => void) | null = null
	private readonly reading = new Set<RangeStatistics>()
	// Whether a rule's formula only the workbook's engine calculates (readsEngine), once asked.
	private engineRead: boolean | undefined
	// The pass under way (0: none) and the passes numbered so far: what a rule resolved is kept for its pass alone.
	private passId = 0
	private passes = 0

	// `previous`: the formats this sheet had before an edit rewrote them; their statistics stand in until these are
	// read (a structure edit then shows the last known ranks, not none).
	constructor(
		sheet: SheetId,
		blocks: readonly CfBlock[],
		host: FormulaHost,
		previous: SheetConditionalFormats | null = null,
		firstMatch = false
	) {
		this.sheet = sheet
		this.host = host
		this.firstMatch = firstMatch
		this.evaluator = new FormulaEvaluator(host)

		const list: PreparedRule[] = []
		const indexes = new Map<string, RangeIndex>()
		const counting = new Set<string>()

		for (const block of blocks) {
			if (block.ranges.length === 0) continue

			const key = block.ranges
				.map(range => `${String(range.startRow)},${String(range.startCol)},${String(range.endRow)},${String(range.endCol)}`)
				.join(" ")
			let index = indexes.get(key)

			if (index === undefined) {
				index = new RangeIndex(block.ranges)
				indexes.set(key, index)
			}

			for (const rule of block.rules) {
				list.push(new PreparedRule(rule, block, list.length, index, key))

				if (rule.type === "uniqueValues" || rule.type === "duplicateValues") counting.add(key)
			}
		}

		const before = new Map<number, PreparedRule>()

		for (const rule of previous?.rules ?? []) before.set(rule.order, rule)

		for (const rule of list) {
			if (!STATISTIC_TYPES.has(rule.rule.type) || this.statistics.has(rule.rangesKey)) continue

			const old = before.get(rule.order)
			const fallback = old?.rule.type === rule.rule.type ? (previous?.statistics.get(old.rangesKey) ?? null) : null

			this.statistics.set(rule.rangesKey, new RangeStatistics(sheet, host, rule.index, counting.has(rule.rangesKey), fallback))
		}

		// By priority, the lower number first; ties keep the file's order.
		list.sort((a, b) => a.rule.priority - b.rule.priority || a.order - b.order)
		this.rules = list
	}

	// The sheets the rules' formulas read (through names too); `all` when one reads a sheet only known at run time
	// (INDIRECT, OFFSET), `spills` when one reads a spill range (ANCHORARRAY).
	sheetsRead(): { readonly all: boolean; readonly spills: boolean; readonly engine: boolean; readonly names: ReadonlySet<string> } {
		const names = new Set<string>()
		let all = false
		let spills = false
		let engine = false

		for (const rule of this.rules) {
			for (const text of rule.texts) {
				const read = formulaSheets(text, this.sheet, this.host)

				all ||= read.all
				spills ||= read.spills
				engine ||= read.engine

				for (const name of read.names) names.add(name)
			}
		}

		return { all, spills, engine, names }
	}

	// Runs a tile's evaluations as one pass (FormulaEvaluator.pass): a range its rules read for many cells is read once.
	// Nothing is kept past it, so no edit, recalculation or sheet parsed later can leave a kept read stale.
	pass<T>(work: () => T): T {
		const outer = this.passId

		this.passId = ++this.passes

		try {
			return this.evaluator.pass(work)
		} finally {
			this.passId = outer
		}
	}

	// Whether a rule's formula is one only the workbook's engine calculates (sheetsRead().engine), read once.
	readsEngine(): boolean {
		this.engineRead ??= this.sheetsRead().engine

		return this.engineRead
	}

	// The rules on a range (a tile), in the order they apply.
	rulesOn(range: SheetRange): PreparedRule[] {
		return this.rules.filter(rule => intersects(rule.bounds, range) && rule.index.any(range))
	}

	// The ranges whose tiles show the rules (those `which` names).
	lookRanges(which: (rule: PreparedRule) => boolean = () => true): SheetRange[] {
		const seen = new Set<RangeIndex>()
		const ranges: SheetRange[] = []

		for (const rule of this.rules) {
			if (seen.has(rule.index) || !which(rule)) continue

			seen.add(rule.index)
			appendAll(ranges, addedRanges(rule.index))
		}

		return ranges
	}

	// Drops what the rules computed from cells of `range` on `sheet` (named `sheetName`), adding the ranges whose look
	// may change with them.
	changed(sheet: SheetId, sheetName: string, range: SheetRange, add: (range: SheetRange) => void): void {
		const own = sheet === this.sheet
		const upper = sheetName.toUpperCase()

		const added = new Set<RangeIndex>()

		for (const rule of this.rules) {
			let hit = false

			// The bands of the statistics the change touched are read again when next asked for.
			if (own && this.statistics.get(rule.rangesKey)?.invalidate(range) === true) hit = true

			if (rule.formulas.length > 0) {
				const reads =
					rule.reads === null ||
					(own && rule.reads.get("")?.any(range) === true) ||
					rule.reads.get(upper)?.any(range) === true ||
					rule.formulas.some(formula => !(formula instanceof Unsupported) && formula.volatile)

				if (reads) {
					rule.constants = []
					hit = true
				}
			}

			if (hit && !added.has(rule.index)) {
				added.add(rule.index)

				for (const part of addedRanges(rule.index)) add(part)
			}
		}
	}

	// The formula's value as a scalar for a cell (by the workbook's engine where it is not calculated here), or
	// Unsupported.
	private formulaValue(rule: PreparedRule, index: number, row: number, col: number): Scalar {
		const formula = rule.formulas[index]
		const text = rule.texts[index]

		if (formula === undefined || text === undefined) return null

		const position = { sheet: this.sheet, anchorRow: rule.anchorRow, anchorCol: rule.anchorCol, row, col }

		if (formula instanceof Unsupported) {
			const value = this.host.calculate?.(text, position)

			if (value === undefined) throw formula

			return this.evaluator.scalar(value)
		}

		const constant = !formula.relative && !formula.volatile

		if (constant && rule.constants[index] !== undefined) return rule.constants[index] ?? null

		const value = this.evaluator.scalar(this.evaluator.calculate(text, position))

		if (constant) rule.constants[index] = value

		return value
	}

	private statisticsOf(rule: PreparedRule): RangeStatistics {
		const statistics = this.statistics.get(rule.rangesKey)

		if (statistics === undefined) throw new Error("A rule without statistics asked for them")

		return statistics
	}

	private stats(rule: PreparedRule): RangeTotals {
		const statistics = this.statisticsOf(rule)

		return (this.deferred(rule, statistics) ? statistics.known() : null) ?? statistics.ensure()
	}

	private occurrences(rule: PreparedRule, value: Scalar): number {
		const statistics = this.statisticsOf(rule)

		return statistics.occurrences(value, this.deferred(rule, statistics))
	}

	// Whether a rule's statistics are read later (more bands wait than an edit reads at once, and something is known
	// meanwhile); the read is then started.
	private deferred(rule: PreparedRule, statistics: RangeStatistics): boolean {
		const later = this.later

		if (later === null || statistics.pending(SYNC_BANDS) <= SYNC_BANDS || statistics.known() === null) return false

		this.readLater(rule, statistics, later)

		return true
	}

	private readLater(
		rule: PreparedRule,
		statistics: RangeStatistics,
		later: (statistics: RangeStatistics, ranges: readonly SheetRange[]) => void
	): void {
		if (this.reading.has(statistics)) return

		this.reading.add(statistics)

		const ranges: SheetRange[] = []
		const seen = new Set<RangeIndex>()

		for (const other of this.rules) {
			if (other.rangesKey !== rule.rangesKey || seen.has(other.index)) continue

			seen.add(other.index)
			appendAll(ranges, addedRanges(other.index))
		}

		later(statistics, ranges)
	}

	// The read started by readLater is done (or failed).
	readDone(statistics: RangeStatistics): void {
		this.reading.delete(statistics)
	}

	// Whether a rule's statistics can be shown: read, or known while they are read later (whose read is then
	// started). Nothing known yet: the rule waits, and its tiles are patched once they are read.
	private available(rule: PreparedRule): boolean {
		const statistics = this.statistics.get(rule.rangesKey)

		if (statistics === undefined) return true
		if (this.warming) return statistics.complete

		const later = this.later

		if (later === null || statistics.known() !== null || statistics.pending(SYNC_BANDS) <= SYNC_BANDS) return true

		this.readLater(rule, statistics, later)

		return false
	}

	// Computes what the rules over ranges compute from their cells, a band of rows at a time, before a tile needs it
	// (the sheet's first tiles then never wait for a whole column's statistics). The ranges whose tiles left rules
	// out meanwhile are returned.
	*warm(): Generator<void, SheetRange[]> {
		const warmed: SheetRange[] = []
		const seen = new Set<RangeIndex>()

		for (const rule of this.rules) {
			if (!STATISTIC_TYPES.has(rule.rule.type)) continue

			try {
				yield* this.statisticsOf(rule).steps()
			} catch (error) {
				if (!(error instanceof Unsupported)) throw error
			}

			if (!seen.has(rule.index)) {
				seen.add(rule.index)
				appendAll(warmed, addedRanges(rule.index))
			}
		}

		return warmed
	}

	// The value a top/bottom rule's cells reach (ties at it included), as LibreOffice counts them: N items, or
	// N percent of the numbers rounded down; NaN when none qualify.
	private topThreshold(rule: CfRule, totals: RangeTotals): number {
		const count = totals.count

		if (rule.type !== "top10" || count === 0) return Number.NaN

		const limit = rule.percent ? Math.floor((count * rule.rank) / 100) : Math.floor(rule.rank)

		if (limit <= 0) return Number.NaN
		if (limit >= count) return rule.bottom ? totals.max : totals.min

		// The (limit)th best value: everything at least as good as it qualifies.
		return rule.bottom ? totals.nth(limit - 1) : totals.nth(count - limit)
	}

	// A threshold of a scale, a bar or an icon set from its value object (§18.3.1.11): "percent" is that far between
	// the range's lowest and highest number, "percentile" PERCENTILE.INC of its numbers.
	private cfvoValue(rule: PreparedRule, cfvo: Cfvo, stats: RangeTotals, formulaIndex: number): number {
		const min = stats.min
		const max = stats.max
		let given = Number.NaN

		if (formulaIndex >= 0) {
			const value = this.formulaValue(rule, formulaIndex, rule.anchorRow, rule.anchorCol)

			if (typeof value === "number") given = value
		} else if (cfvo.value !== null) given = Number(cfvo.value)

		switch (cfvo.type) {
			case "min":
				return min
			case "max":
				return max
			case "autoMin":
				return Math.min(0, min)
			case "autoMax":
				return Math.max(0, max)
			case "num":
			case "formula":
				return given
			case "percent":
				return min + ((max - min) * given) / 100
			case "percentile":
				return stats.percentile(given / 100)
		}
	}

	// Whether a rule holds for a cell (its value given), and what it adds to the cell's look.
	private apply(
		rule: PreparedRule,
		value: Scalar,
		row: number,
		col: number,
		look: CfLook,
		undecided: Undecided | null,
		colorOf: ColorOf,
		rightToLeft: boolean
	): boolean {
		const r = rule.rule

		switch (r.type) {
			case "cellIs": {
				if (value instanceof FormulaError) return false

				const first = this.formulaValue(rule, 0, row, col)

				if (first instanceof FormulaError) return false

				if (r.operator === "equal" || r.operator === "notEqual")
					return this.dxf(look, undecided, r, equalValues(value, first) === (r.operator === "equal"))

				const order = compareValues(value, first)

				switch (r.operator) {
					case "lessThan":
						return this.dxf(look, undecided, r, order < 0)
					case "lessThanOrEqual":
						return this.dxf(look, undecided, r, order <= 0)
					case "greaterThanOrEqual":
						return this.dxf(look, undecided, r, order >= 0)
					case "greaterThan":
						return this.dxf(look, undecided, r, order > 0)
					case "between":
					case "notBetween": {
						const second = this.formulaValue(rule, 1, row, col)

						if (second instanceof FormulaError) return false

						const other = compareValues(value, second)
						// Either bound may be the lower (as LibreOffice and Excel read them).
						const inside = (order >= 0 && other <= 0) || (order <= 0 && other >= 0)

						return this.dxf(look, undecided, r, r.operator === "between" ? inside : !inside)
					}
					default:
						return false
				}
			}
			case "top10": {
				if (typeof value !== "number") return false

				const threshold = this.topThreshold(r, this.stats(rule))

				if (Number.isNaN(threshold)) return false

				return this.dxf(look, undecided, r, r.bottom ? value <= threshold : value >= threshold)
			}
			case "aboveAverage": {
				const stats = this.stats(rule)

				if (typeof value !== "number" || Number.isNaN(stats.average)) return false

				const limit = stats.average + (r.aboveAverage ? 1 : -1) * r.stdDev * stats.deviation
				const order = compareNumbers(value, limit)
				const holds = r.aboveAverage ? (r.equalAverage ? order >= 0 : order > 0) : r.equalAverage ? order <= 0 : order < 0

				return this.dxf(look, undecided, r, holds)
			}
			case "uniqueValues":
			case "duplicateValues": {
				if (valueKey(value) === null) return false

				const count = this.occurrences(rule, value)

				return this.dxf(look, undecided, r, r.type === "uniqueValues" ? count === 1 : count > 1)
			}
			case "colorScale": {
				if (typeof value !== "number") return false

				const scale = this.resolved(rule, colorOf)

				if (scale?.kind !== "colorScale") return false

				const { points, colors } = scale
				let rgb = colors[0] ?? 0

				if (value >= (points[points.length - 1] ?? 0)) {
					rgb = colors[colors.length - 1] ?? 0
				} else if (value > (points[0] ?? 0)) {
					for (let i = 1; i < points.length; i++) {
						const low = points[i - 1] ?? 0
						const high = points[i] ?? 0

						if (value <= high) {
							rgb = high === low ? (colors[i] ?? 0) : lerp(colors[i - 1] ?? 0, colors[i] ?? 0, (value - low) / (high - low))
							break
						}
					}
				}

				if ((look.fill === null || (this.firstMatch && look.fill.kind === "dxf")) && undecided?.fill !== true)
					look.fill = { kind: "solid", rgb }

				return true
			}
			case "dataBar": {
				const bar = r.dataBar

				if (bar === null || typeof value !== "number") return false

				const resolved = this.resolved(rule, colorOf)

				if (resolved?.kind !== "dataBar") return false

				if (look.bar === null && undecided?.bar !== true) {
					look.bar = barLook(bar, value, resolved, rightToLeft)

					if (!bar.showValue) look.hideValue = true
				}

				return true
			}
			case "iconSet": {
				const set = r.iconSet

				if (set === null || typeof value !== "number") return false

				const resolved = this.resolved(rule, colorOf)

				if (resolved?.kind !== "iconSet") return false

				const { count, thresholds } = resolved
				let index = 0

				for (let i = 1; i < count; i++) {
					const threshold = thresholds[i] ?? Number.NaN

					if (Number.isNaN(threshold)) continue
					const order = compareNumbers(value, threshold)

					if (order > 0 || ((set.cfvos[i] as Cfvo).gte && order === 0)) index = i
				}

				if (set.reverse) index = count - 1 - index

				if (look.icon === null && undecided?.icon !== true) {
					const custom = set.custom?.[set.reverse ? count - 1 - index : index] ?? null
					const name = custom === null ? set.set : custom.set
					const icon = custom === null ? index : custom.id
					const setIndex = iconSetIndex(name)

					if (setIndex >= 0 && icon >= 0 && icon < iconCount(name)) look.icon = { set: setIndex, icon }
					if (!set.showValue) look.hideValue = true
				}

				return true
			}
			default: {
				if (!FORMULA_TYPES.has(r.type)) return false

				return this.dxf(look, undecided, r, ruleTruth(this.formulaValue(rule, 0, row, col)))
			}
		}
	}

	// What a scale, bar or icon set rule resolves (Resolved): kept on the rule for the pass under way, worked out anew
	// outside one. A formula threshold not calculated here throws Unsupported for every cell, as it would unkept.
	private resolved(rule: PreparedRule, colorOf: ColorOf): Resolved {
		let resolved = rule.resolved

		if (this.passId === 0 || rule.resolvedPass !== this.passId) {
			try {
				resolved = this.resolve(rule, colorOf)
			} catch (error) {
				if (!(error instanceof Unsupported)) throw error

				resolved = error
			}

			rule.resolved = resolved
			rule.resolvedPass = this.passId
		}

		if (resolved instanceof Unsupported) throw resolved

		return resolved
	}

	private resolve(rule: PreparedRule, colorOf: ColorOf): Resolved {
		const r = rule.rule

		switch (r.type) {
			case "colorScale": {
				const scale = r.colorScale

				if (scale === null || scale.cfvos.length < 2 || scale.colors.length < scale.cfvos.length) return null

				const stats = this.stats(rule)
				const points: number[] = []

				for (const cfvo of scale.cfvos) {
					const point = this.cfvoValue(rule, cfvo, stats, rule.cfvoFormula(cfvo))

					if (Number.isNaN(point)) return null

					points.push(point)
				}

				return { kind: "colorScale", points, colors: scale.colors.map(color => colorOf(color)) }
			}
			case "dataBar": {
				const bar = r.dataBar

				if (bar === null) return null

				const stats = this.stats(rule)
				const low = this.cfvoValue(rule, bar.min, stats, rule.cfvoFormula(bar.min))
				const high = this.cfvoValue(rule, bar.max, stats, rule.cfvoFormula(bar.max))

				if (Number.isNaN(low) || Number.isNaN(high)) return null

				return {
					kind: "dataBar",
					low: Math.min(low, high),
					high: Math.max(low, high),
					fill: colorOf(bar.color),
					negativeFill: colorOf(bar.negativeFill),
					border: bar.border === null ? -1 : colorOf(bar.border),
					negativeBorder: bar.border === null ? -1 : colorOf(bar.negativeBorder),
					axisColor: bar.axisColor === null ? -1 : colorOf(bar.axisColor)
				}
			}
			case "iconSet": {
				const set = r.iconSet

				if (set === null) return null

				const stats = this.stats(rule)
				const count = Math.min(iconCount(set.set), set.cfvos.length)
				const thresholds: number[] = [Number.NaN]

				for (let i = 1; i < count; i++) {
					const cfvo = set.cfvos[i] as Cfvo

					thresholds.push(this.cfvoValue(rule, cfvo, stats, rule.cfvoFormula(cfvo)))
				}

				return { kind: "iconSet", count, thresholds }
			}
			default:
				return null
		}
	}

	// A rule's look added where the look has nothing yet and nothing is undecided; its holding returned.
	private dxf(look: CfLook, undecided: Undecided | null, rule: CfRule, holds: boolean): boolean {
		if (!holds || rule.dxf === null) return holds

		const dxf = rule.dxf

		if (dxf.font !== undefined) {
			let font: XlsxFont = dxf.font

			if (undecided !== null && undecided.font.size > 0)
				font = Object.fromEntries(Object.entries(font).filter(([key]) => !undecided.font.has(key))) as XlsxFont

			look.font = look.font === null ? font : { ...font, ...look.font }
		}

		if (dxf.fill !== undefined && look.fill === null && undecided?.fill !== true) {
			const fill = dxf.fill
			const shows = fill.kind === "gradient" || fill.pattern !== "none" || fill.fg !== undefined || fill.bg !== undefined

			if (shows) look.fill = { kind: "dxf", fill }
		}

		const border = dxf.border

		if (border !== undefined) {
			if (look.top === null && undecided?.top !== true && border.top?.style !== undefined) look.top = border.top
			if (look.bottom === null && undecided?.bottom !== true && border.bottom?.style !== undefined) look.bottom = border.bottom
			if (look.left === null && undecided?.left !== true && border.left?.style !== undefined) look.left = border.left
			if (look.right === null && undecided?.right !== true && border.right?.style !== undefined) look.right = border.right
		}

		if (look.numFmt === null && undecided?.numFmt !== true && dxf.numFmt !== undefined && dxf.numFmt.code !== "")
			look.numFmt = dxf.numFmt.code

		return holds
	}

	// What a rule that could not be calculated might set, left undecided for the rules below it (never guessed).
	private undecide(rule: CfRule, undecided: Undecided): void {
		switch (rule.type) {
			case "colorScale":
				undecided.fill = true
				return
			case "dataBar":
				undecided.bar = true
				return
			case "iconSet":
				undecided.icon = true
				return
			default:
				break
		}

		const dxf = rule.dxf

		if (dxf === null) return

		if (dxf.font !== undefined) for (const key of Object.keys(dxf.font)) undecided.font.add(key)

		if (dxf.fill !== undefined) undecided.fill = true

		if (dxf.border?.top?.style !== undefined) undecided.top = true
		if (dxf.border?.bottom?.style !== undefined) undecided.bottom = true
		if (dxf.border?.left?.style !== undefined) undecided.left = true
		if (dxf.border?.right?.style !== undefined) undecided.right = true
		if (dxf.numFmt !== undefined && dxf.numFmt.code !== "") undecided.numFmt = true
	}

	// The look of one cell from the rules on it, in the order they apply; null when none holds. `value` is the
	// cell's; `covers[i]` (a tile's cells) says whether rules[i] covers the cell at `cell`.
	look(
		rules: readonly PreparedRule[],
		covers: readonly Uint8Array[],
		cell: number,
		value: Scalar,
		row: number,
		col: number,
		colorOf: ColorOf,
		rightToLeft: boolean,
		status?: CfLookStatus
	): CfLook | null {
		let look: CfLook | null = null
		let undecided: Undecided | null = null
		// Where only the first style applies: a rule held, or may hold but is not known here; no later one is read.
		let styled = false

		for (let i = 0; i < rules.length; i++) {
			const rule = rules[i] as PreparedRule

			if (covers[i]?.[cell] !== 1) continue

			const styles = this.firstMatch && !SCALED_TYPES.has(rule.rule.type)

			if (styles && (styled || rule.rule.dxf === null)) continue

			// Nothing is known of its statistics yet: the tile is patched once they are read.
			if (STATISTIC_TYPES.has(rule.rule.type) && !this.available(rule)) {
				if (status !== undefined) status.undecided = true
				if (styles) styled = true

				continue
			}

			const next: CfLook = look ?? {
				font: null,
				fill: null,
				top: null,
				bottom: null,
				left: null,
				right: null,
				numFmt: null,
				bar: null,
				icon: null,
				hideValue: false
			}
			let holds: boolean

			try {
				holds = this.apply(rule, value, row, col, next, undecided, colorOf, rightToLeft)
			} catch (error) {
				if (!(error instanceof Unsupported)) throw error

				// A formula not calculated here: the rule is not applied (never guessed), and what it would decide
				// is not decided below it either: whether it stops, and what it would set.
				if (status !== undefined) status.undecided = true
				if (rule.rule.stopIfTrue) break

				if (styles) {
					styled = true

					continue
				}

				undecided ??= {
					font: new Set(),
					fill: false,
					top: false,
					bottom: false,
					left: false,
					right: false,
					numFmt: false,
					bar: false,
					icon: false
				}
				this.undecide(rule.rule, undecided)
				// The scale's colour would be over a style's fill.
				if (this.firstMatch && undecided.fill && look?.fill?.kind === "dxf") look.fill = null

				continue
			}

			if (holds) look = next
			if (holds && styles) styled = true
			if (holds && rule.rule.stopIfTrue) break
		}

		return look
	}

	// The looks of the cells of `within` the rules hold on, by `visit` (each cell's value from `value`), as a tile
	// shows them once every statistic is read: what a filter or a sort by colour or icon reads. Rows from `blankFrom`
	// hold no values (`value` gives null there): down a column, the blank cells the same rules cover and read alike on
	// show one look, read once and visited with the count of rows it holds on. False when a cell's look cannot be told
	// here (a formula not calculated here).
	looksOver(
		within: SheetRange,
		value: (row: number, col: number) => Scalar,
		blankFrom: number,
		colorOf: ColorOf,
		rightToLeft: boolean,
		visit: LookVisit
	): boolean {
		// Only the cells within the rules' bounds: a range may reach far past them (a filter's, a whole column).
		const rules = this.rulesOn(within)
		const range = coverOf(rules, within)

		if (range === null) return true

		const status: CfLookStatus = { undecided: false }
		const pass: LooksPass = {
			rules,
			covers: rules.map(() => COVERED),
			value,
			colorOf,
			rightToLeft,
			status,
			ended: () => status.undecided,
			visit
		}

		this.settled(() => {
			const blank = Math.max(range.startRow, blankFrom)

			if (blank > range.startRow) this.heldLooks(pass, { ...range, endRow: Math.min(range.endRow, blank - 1) })
			if (blank <= range.endRow && !status.undecided) this.blankLooks(pass, { ...range, startRow: blank })
		})

		return !status.undecided
	}

	// The number formats and hidden values the rules give the cells of `within` (rows that may hold values), row by row as
	// a tile shows them, until `ended` says so (asked before each cell). Of the looks `visit` is given, only these two are
	// whole: the other rules are not evaluated, and none is when no rule on the cells has a number format.
	formatsOver(within: SheetRange, value: (row: number, col: number) => Scalar, ended: () => boolean, visit: LookVisit): void {
		const rules = this.formatRules(within)
		const range = coverOf(rules, within)

		if (range === null) return

		const pass: LooksPass = {
			rules,
			covers: rules.map(() => COVERED),
			value,
			colorOf: () => 0,
			rightToLeft: false,
			ended,
			visit
		}

		this.settled(() => this.heldLooks(pass, range))
	}

	// How many columns of `range` rules with a number format reach, counted up to `most`.
	formattedCols(range: SheetRange, most: number): number {
		const reached = new Uint8Array(range.endCol - range.startCol + 1)
		const limit = Math.min(most, reached.length)
		let count = 0

		for (const rule of this.formatRules(range)) {
			if ((rule.rule.dxf?.numFmt?.code ?? "") === "" || SCALED_TYPES.has(rule.rule.type)) continue

			rule.index.each(range, part => {
				const last = Math.min(part.endCol, range.endCol)

				for (let col = Math.max(part.startCol, range.startCol); col <= last && count < limit; col++) {
					if (reached[col - range.startCol] === 1) continue

					reached[col - range.startCol] = 1
					count++
				}
			})

			if (count >= limit) break
		}

		return count
	}

	// The rules on `range` that decide the text its cells show, in the order they apply: those with a number format or
	// hiding the value, and those that may keep one after them from applying. None when none has a number format.
	private formatRules(range: SheetRange): PreparedRule[] {
		const rules = this.rulesOn(range)
		const kept: PreparedRule[] = []
		// What a rule kept so far, applying after the one read, sets.
		let format = false
		let bar = false
		let icon = false

		for (let i = rules.length - 1; i >= 0; i--) {
			const rule = rules[i] as PreparedRule
			const { type, dxf, dataBar, iconSet, stopIfTrue } = rule.rule
			const styles = !SCALED_TYPES.has(type)
			const formats = styles && (dxf?.numFmt?.code ?? "") !== ""
			// The first bar (icon set) that holds is the cell's, and hides its value or not.
			const bars: boolean = type === "dataBar" && (bar || dataBar?.showValue === false)
			const icons: boolean = type === "iconSet" && (icon || iconSet?.showValue === false)

			if (!formats && !bars && !icons && !(stopIfTrue && kept.length > 0) && !(this.firstMatch && format && styles && dxf !== null))
				continue

			kept.push(rule)
			format ||= formats
			bar ||= bars
			icon ||= icons
		}

		return format ? kept.reverse() : []
	}

	// Runs `work` as one pass with every statistic read now, none left for later.
	private settled(work: () => void): void {
		const later = this.later
		const warming = this.warming

		this.later = null
		this.warming = false

		try {
			this.pass(work)
		} finally {
			this.later = later
			this.warming = warming
		}
	}

	// looksOver and formatsOver on rows holding values, cell by cell.
	private heldLooks(pass: LooksPass, range: SheetRange): void {
		const { rules, covers, value, colorOf, rightToLeft, status, ended, visit } = pass
		// Each cell's rules (positions in `rules`, ascending) from the rules' own parts clipped to the range, as an id
		// of a list held once: one number per cell, however many rules and blocks there are.
		const width = range.endCol - range.startCol + 1
		const onCell = new Int32Array((range.endRow - range.startRow + 1) * width)
		const lists: number[][] = [[]]
		// A list's id with one more rule after it, by list id * rules + position.
		const grown = new Map<number, number>()

		rules.forEach((rule, position) => {
			rule.index.each(range, part => {
				const startRow = Math.max(part.startRow, range.startRow)
				const endRow = Math.min(part.endRow, range.endRow)
				const startCol = Math.max(part.startCol, range.startCol)
				const endCol = Math.min(part.endCol, range.endCol)

				for (let row = startRow; row <= endRow; row++)
					for (
						let cell = (row - range.startRow) * width + startCol - range.startCol, last = cell + endCol - startCol;
						cell <= last;
						cell++
					) {
						const id = onCell[cell] as number
						const list = lists[id] as number[]

						// Parts of one rule may overlap: it is listed once.
						if (list[list.length - 1] === position) continue

						const key = id * rules.length + position
						let next = grown.get(key)

						if (next === undefined) {
							next = lists.length
							lists.push([...list, position])
							grown.set(key, next)
						}

						onCell[cell] = next
					}
			})
		})

		// A list's rules, made when a cell first reads it (a list only grown through is never read).
		const byList: (PreparedRule[] | undefined)[] = []

		for (let index = 0; index < onCell.length; index++) {
			const id = onCell[index] as number

			if (id === 0) continue
			if (ended()) return

			const row = range.startRow + Math.floor(index / width)
			const col = range.startCol + (index % width)
			const on = (byList[id] ??= (lists[id] as number[]).map(position => rules[position] as PreparedRule))
			const look = this.look(on, covers, 0, value(row, col), row, col, colorOf, rightToLeft, status)

			if (look !== null && status?.undecided !== true) visit(row, col, look, 1)
		}
	}

	// looksOver on blank rows: cut into blocks the same rules cover; in each, the rows every rule reads alike on are read
	// once per column, the others cell by cell. Visited row by row down each column.
	private blankLooks(pass: LooksPass, range: SheetRange): void {
		const { rules, covers, value, colorOf, rightToLeft, status, ended, visit } = pass
		const rowCuts = new Set([range.startRow, range.endRow + 1])
		const colCuts = new Set([range.startCol, range.endCol + 1])

		for (const rule of rules)
			rule.index.each(range, part => {
				if (part.startRow > range.startRow) rowCuts.add(part.startRow)
				if (part.endRow < range.endRow) rowCuts.add(part.endRow + 1)
				if (part.startCol > range.startCol) colCuts.add(part.startCol)
				if (part.endCol < range.endCol) colCuts.add(part.endCol + 1)
			})

		const rowsAt = [...rowCuts].sort((a, b) => a - b)
		const colsAt = [...colCuts].sort((a, b) => a - b)
		const lookAt = (on: readonly PreparedRule[], row: number, col: number, rows: number): void => {
			const look = this.look(on, covers, 0, value(row, col), row, col, colorOf, rightToLeft, status)

			if (look !== null && status?.undecided !== true) visit(row, col, look, rows)
		}

		for (let i = 0; i + 1 < rowsAt.length && !ended(); i++) {
			const top = rowsAt[i] as number
			const bottom = (rowsAt[i + 1] as number) - 1

			for (let j = 0; j + 1 < colsAt.length && !ended(); j++) {
				const left = colsAt[j] as number
				const right = (colsAt[j + 1] as number) - 1
				const corner: SheetRange = { startRow: top, endRow: top, startCol: left, endCol: left }
				const on = rules.filter(rule => rule.index.any(corner))

				if (on.length === 0) continue

				let alike: [number, number] | null = [top, bottom]

				for (const rule of on) {
					alike = this.alikeRows(rule, alike[0], alike[1])

					if (alike === null) break
				}

				for (let col = left; col <= right && !ended(); col++)
					for (let row = top; row <= bottom && !ended(); row++) {
						if (alike !== null && row === alike[0]) {
							lookAt(on, row, col, alike[1] - alike[0] + 1)

							row = alike[1]

							continue
						}

						lookAt(on, row, col, 1)
					}
			}
		}
	}

	// The rows of top..bottom (blank cells) on which the rule's result is the same on every cell of a column: what its
	// formulas read there lies past the last row holding a value (and does not wrap past the sheet's end). null for none.
	private alikeRows(rule: PreparedRule, top: number, bottom: number): [number, number] | null {
		const reaches = rule.rowReaches()

		if (reaches === null) return null

		let first = top
		let last = bottom

		for (const reach of reaches) {
			const sheet = reach.sheet === null ? this.sheet : this.host.sheetByName(reach.sheet)

			// A sheet the workbook does not have reads as an error, on every row.
			if (sheet === null) continue

			let rows: number

			try {
				rows = this.host.extent(sheet).rows
			} catch (error) {
				if (error instanceof Unsupported) return null

				throw error
			}

			first = Math.max(first, rows - reach.low)
			last = Math.min(last, SHEET_MAX_ROWS - 1 - reach.high)
		}

		return first <= last ? [first, last] : null
	}
}

type LookVisit = (row: number, col: number, look: CfLook, rows: number) => void

// What a looksOver or formatsOver call reads with.
interface LooksPass {
	readonly rules: readonly PreparedRule[]
	readonly covers: readonly Uint8Array[]
	readonly value: (row: number, col: number) => Scalar
	readonly colorOf: ColorOf
	readonly rightToLeft: boolean
	// Cells whose look is left undecided are not visited; without it, they are with what is told, as on a tile.
	readonly status?: CfLookStatus
	// Whether no further cell is read.
	readonly ended: () => boolean
	readonly visit: LookVisit
}

// The part of `range` within the bounds of `rules`, or null for none.
function coverOf(rules: readonly PreparedRule[], range: SheetRange): SheetRange | null {
	let cover: SheetRange | null = null

	for (const rule of rules) {
		const bounds = rule.bounds

		cover =
			cover === null
				? bounds
				: {
						startRow: Math.min(cover.startRow, bounds.startRow),
						startCol: Math.min(cover.startCol, bounds.startCol),
						endRow: Math.max(cover.endRow, bounds.endRow),
						endCol: Math.max(cover.endCol, bounds.endCol)
					}
	}

	return cover === null
		? null
		: {
				startRow: Math.max(cover.startRow, range.startRow),
				startCol: Math.max(cover.startCol, range.startCol),
				endRow: Math.min(cover.endRow, range.endRow),
				endCol: Math.min(cover.endCol, range.endCol)
			}
}

// One cell, covered: what `look` reads for each rule already known to cover the cell.
const COVERED = new Uint8Array([1])

// Whether a look left something undecided (a rule whose formula is not calculated here).
export interface CfLookStatus {
	undecided: boolean
}

function barLook(
	bar: NonNullable<CfRule["dataBar"]>,
	value: number,
	resolved: Extract<Resolved, { readonly kind: "dataBar" }>,
	rightToLeft: boolean
): CfBarLook {
	const { low, high } = resolved
	const clamped = Math.max(low, Math.min(high, value))
	const negative = clamped < 0
	let start = 0
	let end: number
	let axis = Number.NaN
	const axisShown = bar.extended && bar.axisPosition !== "none" && (bar.axisPosition === "middle" || low < 0)

	if (!axisShown) {
		const fraction = high === low ? 1 : (clamped - low) / (high - low)

		end = (bar.minLength + fraction * (bar.maxLength - bar.minLength)) / 100
	} else {
		// The axis where 0 falls between the range's ends (at the middle when asked); bars run from it.
		const scale = Math.max(Math.abs(low), Math.abs(high))

		axis = bar.axisPosition === "middle" ? 0.5 : high <= 0 ? 1 : -low / (high - low)

		const span =
			bar.axisPosition === "middle"
				? scale === 0
					? 0
					: (Math.abs(clamped) / scale) * 0.5
				: clamped >= 0
					? high <= 0
						? 0
						: (clamped / high) * (1 - axis)
					: low >= 0
						? 0
						: (clamped / low) * axis

		start = negative ? axis - span : axis
		end = negative ? axis : axis + span
	}

	// Laid out left to right; the sheet's own direction is the grid's to mirror.
	const mirror = (bar.direction === "leftToRight" && rightToLeft) || (bar.direction === "rightToLeft" && !rightToLeft)

	if (mirror) {
		;[start, end] = [1 - end, 1 - start]

		if (!Number.isNaN(axis)) axis = 1 - axis
	}

	return {
		start,
		end,
		axis,
		fill: negative ? resolved.negativeFill : resolved.fill,
		border: negative ? resolved.negativeBorder : resolved.border,
		axisColor: Number.isNaN(axis) ? -1 : resolved.axisColor,
		flags: bar.gradient ? CfBarFlag.GRADIENT : 0
	}
}

export type { PreparedRule }
