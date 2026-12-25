import { EmptyValue, HyperFormula, SimpleRangeValue } from "hyperformula"
import { MAX_COLUMNS, MAX_ROWS } from "../model/model"
import { MAX_RANGE_CELLS } from "../refs/formulaRefs"
import { providedSheet } from "./providedCells"
import { arrayVector, lookupValue, nearestIndex, sortedIndex, type Vector } from "./functions/values"
import { cutBlocksBy, type PluginScalar } from "./functions/plugin"

// Whole-column (A:A) and whole-row (1:1) references, as far as the engine reads them. HyperFormula ends one at the
// sheet's height (or width), so a single cell written in the grid's last row makes every whole-column reference of
// that sheet read a million cells at each recalculation, whichever column the cell is in. Here they end one row past
// the last cell of the columns (rows) that the sheet's whole-column (whole-row) references cover, one end for all of
// them and for the sheets a formula pairs with it, so paired ranges keep one size (SUMIFS(A:A,B:B,…),
// SUMIFS(One!B:B,Two!A:A,…)). Past that end every covered column is empty, so what a reference sums, counts or finds
// is unchanged; what reads Excel's full 1,048,576 rows (ROWS, blank counts, the last match) adds the empty rest
// itself (functions/plugin.ts wholeTail). Only cells holding something count: the empty cells the engine keeps for
// what finite ranges read (and a sparse block's far corner, sparseRanges.ts) are read as empty wherever the end is.
//
// Across, a whole range keeps its columns (rows) unless reading them to that end would take more than
// MAX_RANGE_CELLS cells (A:XFD, 1:1048576): then it reads them only as far as the last filled column (row) of its
// sheets, every one past that empty in every row it reads, and its cells read are at most wholeReadCells. The
// formula engine holds a formula that would read more (formulaEngine.ts unreadable).
//
// A block of more than MAX_RANGE_CELLS cells (a lookup table's $A$2:$X$100000) is read the same way along its rows
// (blockRead): as many rows as its sheet's filled cells reach past row 1, one more, so every block of a sheet reads as
// many and paired blocks keep one size; its columns are read whole, so its empty rest is whole rows, as a whole
// column's is. What reads Excel's full block (ROWS, blank counts) adds that rest itself, as for a whole range
// (functions/plugin.ts). The formula engine holds a formula whose block, so read, is still past MAX_RANGE_CELLS, and
// checks it again as the sheet's cells grow. A smaller block of more than one row spanning the rows of such a block on
// its sheet (INDEX's lookup column beside the table, XLOOKUP's) is cut short with it, so the two keep pairing.

type Graph = HyperFormula["dependencyGraph"]

interface Address {
	readonly row: number
	readonly col: number
}

interface WholeRange {
	readonly sheet: number
	readonly start: Address
	readonly end: Address
}

// A sheet's covered columns (or rows) and where their last cell is, along one axis.
interface Axis {
	// Covered indices, ascending, as [first, last] pairs.
	spans: [number, number][]
	// One past the last cell of the covered indices; -1 until read.
	end: number
}

// One past the last filled row (height) and column (width).
export interface Extent {
	readonly height: number
	readonly width: number
}

interface SheetState {
	columns: Axis
	rows: Axis
	// The sheet's filled cells' extent; null until read.
	extent: Extent | null
}

function covers(spans: readonly [number, number][], first: number, last: number): boolean {
	for (const [from, to] of spans) if (from <= first && last <= to) return true

	return false
}

function cover(spans: [number, number][], first: number, last: number): [number, number][] {
	const merged: [number, number][] = []
	let next: [number, number] = [first, last]

	for (const span of [...spans].sort((a, b) => a[0] - b[0])) {
		if (span[1] + 1 < next[0] || next[1] + 1 < span[0]) merged.push(span)
		else next = [Math.min(span[0], next[0]), Math.max(span[1], next[1])]
	}

	merged.push(next)

	return merged.sort((a, b) => a[0] - b[0])
}

// The engine's cell storage of one sheet (AddressMapping's strategies), read for where the last cell is: sparse
// keeps a map of rows per column, dense an array of columns per row.
interface Storage {
	readonly mapping: unknown
	getHeight(): number
}

// The engine's empty-cell vertex class's prototype (not exported), found from a throwaway engine.
let emptyPrototype: object | null = null

// Whether a vertex of the engine's cell storage holds something: a value, a formula or an array's cell.
function filled(vertex: unknown): boolean {
	return typeof vertex === "object" && vertex !== null && Object.getPrototypeOf(vertex) !== emptyPrototype
}

function lastRowIn(storage: Storage, spans: readonly [number, number][]): number {
	if (spans.length === 0) return 0

	const mapping = storage.mapping
	let last = -1

	if (mapping instanceof Map) {
		for (const [first, end] of spans) {
			for (let col = first; col <= end; col++) {
				const rows: unknown = mapping.get(col)

				if (!(rows instanceof Map)) continue

				for (const [row, vertex] of rows as Map<number, unknown>) if (row > last && filled(vertex)) last = row
			}
		}

		return last + 1
	}

	if (!Array.isArray(mapping)) return storage.getHeight()

	for (let row = Math.min(mapping.length, storage.getHeight()) - 1; row >= 0; row--) {
		const line: unknown = mapping[row]

		if (!Array.isArray(line)) continue

		for (const [first, end] of spans) {
			for (let col = first; col <= Math.min(end, line.length - 1); col++) if (filled(line[col])) return row + 1
		}
	}

	return 0
}

function lastColumnIn(storage: Storage, spans: readonly [number, number][]): number {
	if (spans.length === 0) return 0

	const mapping = storage.mapping
	let last = -1

	if (mapping instanceof Map) {
		for (const [col, rows] of mapping as Map<number, unknown>) {
			if (col <= last || !(rows instanceof Map)) continue

			const column = rows as Map<number, unknown>

			for (const [first, end] of spans) {
				if (column.size <= end - first + 1) {
					for (const [row, vertex] of column) {
						if (row >= first && row <= end && filled(vertex)) {
							last = col
							break
						}
					}
				} else for (let row = first; row <= end && col > last; row++) if (filled(column.get(row))) last = col

				if (col === last) break
			}
		}

		return last + 1
	}

	if (!Array.isArray(mapping)) return Number.POSITIVE_INFINITY

	for (const [first, end] of spans) {
		for (let row = first; row <= Math.min(end, mapping.length - 1); row++) {
			const line: unknown = mapping[row]

			if (!Array.isArray(line)) continue

			for (let col = line.length - 1; col > last; col--) {
				if (filled(line[col])) {
					last = col
					break
				}
			}
		}
	}

	return last + 1
}

// One past the last filled row and column of a sheet's cells.
function filledExtent(storage: Storage): Extent {
	const mapping = storage.mapping
	let height = 0
	let width = 0

	if (mapping instanceof Map) {
		for (const [col, rows] of mapping as Map<number, unknown>) {
			if (!(rows instanceof Map)) continue

			for (const [row, vertex] of rows as Map<number, unknown>) {
				if (!filled(vertex)) continue

				height = Math.max(height, row + 1)
				width = Math.max(width, col + 1)
			}
		}

		return { height, width }
	}

	if (!Array.isArray(mapping)) return { height: storage.getHeight(), width: MAX_COLUMNS }

	mapping.forEach((line: unknown, row) => {
		if (!Array.isArray(line)) return

		for (let col = line.length - 1; col >= width; col--) {
			if (filled(line[col])) {
				width = col + 1
				break
			}
		}

		if (line.some(filled)) height = row + 1
	})

	return { height, width }
}

// The most cells a whole-column (`columns`) or whole-row range of `span` columns (rows) reads where its sheets'
// filled cells end at `height` and `width` (its sheet's, or the most of the sheets whose whole ranges end with it):
// down (across) one past the last filled row (column), across (down) its every column (row) unless that reads more
// than MAX_RANGE_CELLS, else as far as the last filled one.
export function wholeReadCells(columns: boolean, span: number, height: number, width: number): number {
	const along = columns ? Math.min(MAX_ROWS, height + 1) : Math.min(MAX_COLUMNS, width + 1)

	if (span * along <= MAX_RANGE_CELLS) return span * along

	return along * Math.min(span, Math.max(1, columns ? width : height))
}

// The rows the engine reads of a block of `rows` by `cols` cells where its sheet's filled cells end at `height`: all of
// them within MAX_RANGE_CELLS, at most height + 1 past it. Every column is read.
export function blockRead(rows: number, cols: number, height: number): number {
	return rows * cols <= MAX_RANGE_CELLS ? rows : Math.min(rows, height + 1)
}

// A block's first and last rows as one number.
function spanKey(first: number, last: number): number {
	return first * MAX_ROWS + last
}

// The ends kept for lines first..last at least `end`.
function raise(ends: Map<number, number> | undefined, first: number, last: number, end: number): void {
	if (ends === undefined) return

	if (first === last) {
		const known = ends.get(first)

		if (known !== undefined && known < end) ends.set(first, end)

		return
	}

	for (const [line, known] of ends) if (line >= first && line <= last && known < end) ends.set(line, end)
}

// One engine's whole-range ends, by engine sheet id.
export class WholeRanges {
	private graph: Graph | null = null
	private readonly sheets = new Map<number, SheetState>()
	// Each sheet's group's end (one past its last covered cell), by engine sheet id, as read last; cleared on a change.
	private readonly columnEnds = new Map<number, number>()
	private readonly rowEnds = new Map<number, number>()
	// Each sheet's group's filled extent (the most of its sheets'), by engine sheet id, as read last; cleared on a change.
	private readonly extents = new Map<number, Extent>()
	// Counts every change of what the ends read: the last across computed (read for every address of the range the
	// engine walks) is kept while it stands.
	private version = 0
	private last: { range: WholeRange; version: number; across: number } | null = null
	// The last block cut short whose read was computed, read for every address the engine walks.
	private lastBlock: { range: WholeRange; version: number; rows: number } | null = null
	// Whether a block past MAX_RANGE_CELLS was given to the engine; then, by engine sheet id, the rows of those it holds
	// (spanKey), read from its ranges once they may have changed (a block given, rows moved); and the last range asked
	// about, asked again for every address the engine walks.
	private hugeGiven = false
	private readonly spans = new Map<number, Set<number>>()
	private spansVersion = 0
	private lastSpan: { range: WholeRange; version: number; spans: boolean } | null = null
	// Sheets whose whole columns (rows) one formula pairs (SUMIFS(One!B:B,Two!A:A,…)), by upper-case name: a union of
	// them, by each one's parent. Their ranges end in one place, so the pairs keep one size.
	private readonly links = new Map<string, string>()
	// By engine sheet id, one past the last filled cell of each column (row) a search asked for (filledEnd). Kept apart from
	// version, which a cell written inside its sheet's extent leaves: raised as cells are written, never lowered by one
	// cleared (an end too far costs reads, no result), dropped where cells move.
	private readonly columnFills = new Map<number, Map<number, number>>()
	private readonly rowFills = new Map<number, Map<number, number>>()

	private changed(): void {
		this.columnEnds.clear()
		this.rowEnds.clear()
		this.extents.clear()
		this.version++
	}

	private use(graph: Graph): void {
		if (graph === this.graph) return

		this.graph = graph
		this.reset()
	}

	private state(graph: Graph, sheet: number): SheetState {
		this.use(graph)

		let state = this.sheets.get(sheet)

		if (state === undefined) {
			state = { columns: { spans: [], end: -1 }, rows: { spans: [], end: -1 }, extent: null }
			this.sheets.set(sheet, state)
			this.seed(graph, sheet, state)
		}

		return state
	}

	// Every whole-column and whole-row reference the engine holds, as covered: ranges of one sheet then end at the
	// same place however they come to be read.
	private seed(graph: Graph, sheet: number, state: SheetState): void {
		for (const vertex of graph.graph.getInfiniteRanges()) {
			const range = (vertex as { range?: WholeRange }).range

			if (range?.sheet !== sheet) continue

			if (range.end.row === Number.POSITIVE_INFINITY) state.columns.spans = cover(state.columns.spans, range.start.col, range.end.col)
			else if (range.end.col === Number.POSITIVE_INFINITY) state.rows.spans = cover(state.rows.spans, range.start.row, range.end.row)
		}
	}

	// The sheet's cells, or null for a sheet the engine holds none for (one a formula names that the workbook lacks).
	private storage(graph: Graph, sheet: number): Storage | null {
		try {
			return graph.addressMapping.getStrategyForSheetOrThrow(sheet) as unknown as Storage
		} catch {
			return null
		}
	}

	private root(name: string): string {
		let at = name

		for (let parent = this.links.get(at); parent !== undefined && parent !== at; parent = this.links.get(at)) at = parent

		return at
	}

	// Whether two sheets (by name, any case) have their whole ranges end together.
	linked(one: string, other: string): boolean {
		return this.root(one.toUpperCase()) === this.root(other.toUpperCase())
	}

	// Sheets (by name, any case) that one formula reads whole columns or rows of together.
	link(names: readonly string[]): void {
		const roots = [...new Set(names.map(name => this.root(name.toUpperCase())))]
		const [first] = roots

		if (first === undefined || roots.length < 2) return

		for (const root of roots) this.links.set(root, first)

		this.changed()
	}

	rename(from: string, to: string): void {
		const before = from.toUpperCase()
		const after = to.toUpperCase()

		if (before === after) return

		for (const [name, parent] of [...this.links]) {
			this.links.delete(name)
			this.links.set(name === before ? after : name, parent === before ? after : parent)
		}
	}

	// The engine sheet ids whose whole ranges end together with this sheet's.
	private group(graph: Graph, sheet: number): number[] {
		const name = graph.sheetMapping.getSheetName(sheet)?.toUpperCase()

		if (name === undefined || this.links.size === 0) return [sheet]

		const root = this.root(name)
		const ids = new Set([sheet])

		for (const member of this.links.keys()) {
			if (this.root(member) !== root) continue

			const id = graph.sheetMapping.getSheetId(member)

			if (id !== undefined) ids.add(id)
		}

		return [...ids]
	}

	// One past the last cell of the sheet's columns (rows) that its whole-column (`columns`) or whole-row references cover;
	// 0 without any.
	localEnd(graph: Graph, sheet: number, columns: boolean): number {
		const state = this.state(graph, sheet)
		const axis = columns ? state.columns : state.rows

		if (axis.end < 0) {
			const storage = this.storage(graph, sheet)
			const held = providedSheet(graph.addressMapping, sheet)

			axis.end =
				storage === null || axis.spans.length === 0
					? 0
					: columns
						? Math.max(lastRowIn(storage, axis.spans), held?.lastRowIn(axis.spans) ?? 0)
						: Math.max(lastColumnIn(storage, axis.spans), held?.lastColumnIn(axis.spans) ?? 0)
		}

		return axis.end
	}

	// One past the sheet's last filled row and column.
	extent(graph: Graph, sheet: number): Extent {
		const state = this.state(graph, sheet)

		if (state.extent === null) {
			const storage = this.storage(graph, sheet)
			const held = providedSheet(graph.addressMapping, sheet)?.filledExtent()
			const extent = storage === null ? { height: 0, width: 0 } : filledExtent(storage)

			state.extent =
				held === undefined ? extent : { height: Math.max(extent.height, held.height), width: Math.max(extent.width, held.width) }
		}

		return state.extent
	}

	// The most of the extents of the sheets whose whole ranges end with this sheet's.
	groupExtent(graph: Graph, sheet: number): Extent {
		this.use(graph)

		const known = this.extents.get(sheet)

		if (known !== undefined) return known

		let height = 0
		let width = 0

		for (const member of this.group(graph, sheet)) {
			const extent = this.extent(graph, member)

			height = Math.max(height, extent.height)
			width = Math.max(width, extent.width)
		}

		const extent = { height, width }

		this.extents.set(sheet, extent)

		return extent
	}

	// One past the last filled cell of a sheet's column (`across`: row), or more.
	filledEnd(graph: Graph, sheet: number, line: number, across: boolean): number {
		this.use(graph)

		const fills = across ? this.rowFills : this.columnFills
		let ends = fills.get(sheet)

		if (ends === undefined) {
			ends = new Map()
			fills.set(sheet, ends)
		}

		let end = ends.get(line)

		if (end === undefined) {
			const storage = this.storage(graph, sheet)
			const held = providedSheet(graph.addressMapping, sheet)
			const spans: [number, number][] = [[line, line]]

			end = across
				? Math.max(storage === null ? 0 : lastColumnIn(storage, spans), held?.lastColumnIn(spans) ?? 0)
				: Math.max(storage === null ? 0 : lastRowIn(storage, spans), held?.lastRowIn(spans) ?? 0)
			ends.set(line, end)
		}

		return end
	}

	// Cells of a block may hold values now: the ends kept for its columns and rows reach past it.
	filledTo(sheet: number, top: number, left: number, bottom: number, right: number): void {
		raise(this.columnFills.get(sheet), left, right, bottom + 1)
		raise(this.rowFills.get(sheet), top, bottom, right + 1)
	}

	// How many columns of a whole-column range (rows of a whole-row one) the engine reads: wholeReadCells.
	across(graph: Graph, range: WholeRange, columns: boolean): number {
		this.use(graph)

		const last = this.last

		if (last !== null && last.range === range && last.version === this.version) return last.across

		const span = columns ? range.end.col - range.start.col + 1 : range.end.row - range.start.row + 1
		const along = columns ? this.height(graph, range) : this.width(graph, range)
		let across = span

		if (span * along > MAX_RANGE_CELLS) {
			const extent = this.groupExtent(graph, range.sheet)

			across = Math.min(span, Math.max(1, columns ? extent.width : extent.height))
		}

		this.last = { range, version: this.version, across }

		return across
	}

	// The rows the engine reads of a block cut short (blockRead of one past MAX_RANGE_CELLS), as its sheet's cells stand.
	blockRows(graph: Graph, range: WholeRange): number {
		this.use(graph)

		const last = this.lastBlock

		if (last !== null && last.range === range && last.version === this.version) return last.rows

		const rows = Math.min(range.end.row - range.start.row + 1, this.extent(graph, range.sheet).height + 1)

		this.lastBlock = { range, version: this.version, rows }

		return rows
	}

	// One past the last covered cell of the sheet's group, along whole columns (`columns`) or whole rows.
	private groupEnd(graph: Graph, sheet: number, columns: boolean): number {
		const cache = columns ? this.columnEnds : this.rowEnds
		const known = cache.get(sheet)

		if (known !== undefined) return known

		let end = 0

		for (const member of this.group(graph, sheet)) end = Math.max(end, this.localEnd(graph, member, columns))

		cache.set(sheet, end)

		return end
	}

	private covering(graph: Graph, range: WholeRange, columns: boolean): void {
		const state = this.state(graph, range.sheet)
		const axis = columns ? state.columns : state.rows
		const first = columns ? range.start.col : range.start.row
		const last = columns ? range.end.col : range.end.row

		if (covers(axis.spans, first, last)) return

		axis.spans = cover(axis.spans, first, last)
		axis.end = -1
		this.changed()
	}

	// Where a whole-column range ends: one row past the last cell of the columns its group covers, so a search for a
	// blank finds one (MATCH(TRUE,ISBLANK(A:A),0)); every row from there down is empty.
	height(graph: Graph, range: WholeRange): number {
		this.covering(graph, range, true)

		return Math.min(MAX_ROWS, this.groupEnd(graph, range.sheet, true) + 1)
	}

	width(graph: Graph, range: WholeRange): number {
		this.covering(graph, range, false)

		return Math.min(MAX_COLUMNS, this.groupEnd(graph, range.sheet, false) + 1)
	}

	// Where the sheet's group's whole-column references end (`rows`) and its whole-row references (`cols`) as covered
	// now, without the blank row.
	ends(graph: Graph, sheet: number): { readonly rows: number; readonly cols: number } {
		return { rows: this.groupEnd(graph, sheet, true), cols: this.groupEnd(graph, sheet, false) }
	}

	// The sheets (upper-case names) whose whole ranges end with this sheet's.
	groupNames(graph: Graph, sheet: number): Set<string> {
		const names = new Set<string>()

		for (const id of this.group(graph, sheet)) {
			const name = graph.sheetMapping.getSheetName(id)

			if (name !== undefined) names.add(name.toUpperCase())
		}

		return names
	}

	// What the group's whole-column references read per row they reach (`rows`: each one's columns times the formulas
	// reading it), and its whole-row references per column (`cols`).
	load(graph: Graph, sheet: number): { readonly rows: number; readonly cols: number } {
		const members = new Set(this.group(graph, sheet))
		let rows = 0
		let cols = 0

		for (const vertex of graph.graph.getInfiniteRanges()) {
			const range = (vertex as { range?: WholeRange }).range

			if (range === undefined || !members.has(range.sheet)) continue

			const readers = graph.graph.adjacentNodesCount(vertex)

			if (range.end.row === Number.POSITIVE_INFINITY) rows += readers * (range.end.col - range.start.col + 1)
			else if (range.end.col === Number.POSITIVE_INFINITY) cols += readers * (range.end.row - range.start.row + 1)
		}

		return { rows, cols }
	}

	// A non-empty cell written (a held result's too): the ends move past it when its column (row) is covered.
	written(sheet: number, row: number, col: number): void {
		this.filledTo(sheet, row, col, row, col)

		const state = this.sheets.get(sheet)

		if (state === undefined) return

		const extent = state.extent

		if (extent !== null && (row >= extent.height || col >= extent.width)) {
			state.extent = { height: Math.max(extent.height, row + 1), width: Math.max(extent.width, col + 1) }
			this.extents.clear()
			this.version++
		}

		if (state.columns.end >= 0 && row >= state.columns.end && covers(state.columns.spans, col, col)) {
			state.columns.end = row + 1
			this.columnEnds.clear()
			this.version++
		}

		if (state.rows.end >= 0 && col >= state.rows.end && covers(state.rows.spans, row, row)) {
			state.rows.end = col + 1
			this.rowEnds.clear()
			this.version++
		}
	}

	// Cells moved or arrived other than one by one (rows or columns inserted or removed, a spilled array): every end and
	// what is covered read again. Linked sheets stay linked.
	reset(): void {
		this.sheets.clear()
		this.columnFills.clear()
		this.rowFills.clear()
		this.spans.clear()
		this.spansVersion++
		this.changed()
	}

	// A formula reading a block past MAX_RANGE_CELLS was given to the engine.
	blocksGiven(): void {
		this.hugeGiven = true
		this.spans.clear()
		this.spansVersion++
		this.lastBlock = null
	}

	// Whether a block of no more than MAX_RANGE_CELLS cells and more than one row spans the rows of a block past
	// MAX_RANGE_CELLS of its sheet the engine holds: it is cut short as that one is.
	spansHuge(graph: Graph, range: WholeRange): boolean {
		if (!this.hugeGiven) return false

		this.use(graph)

		const last = this.lastSpan

		if (last !== null && last.range === range && last.version === this.spansVersion) return last.spans

		let spans = this.spans.get(range.sheet)

		if (spans === undefined) {
			spans = new Set()

			for (const vertex of graph.rangeMapping.rangesInSheet(range.sheet)) {
				const held = vertex.range

				if ((held.end.row - held.start.row + 1) * (held.end.col - held.start.col + 1) > MAX_RANGE_CELLS)
					spans.add(spanKey(held.start.row, held.end.row))
			}

			this.spans.set(range.sheet, spans)
		}

		const result = spans.size > 0 && spans.has(spanKey(range.start.row, range.end.row))

		this.lastSpan = { range, version: this.spansVersion, spans: result }

		return result
	}

	// What a cell written at the sheet's far edge makes whole-column (whole-row) references read: whether its column
	// (row) is one they cover.
	reads(sheet: number, row: number, col: number): { readonly rows: boolean; readonly cols: boolean } {
		const state = this.sheets.get(sheet)

		if (state === undefined) return { rows: true, cols: true }

		return { rows: covers(state.columns.spans, col, col), cols: covers(state.rows.spans, row, row) }
	}
}

export interface SearchRange extends WholeRange {
	isFinite(): boolean
	effectiveEndRow(graph: unknown): number
	effectiveEndColumn(graph: unknown): number
}

// What a search reads: a range, or values alone (valuesFromTopLeftCorner).
interface SearchValues {
	readonly range?: SearchRange
	valuesFromTopLeftCorner(): unknown[]
}

// The dependency graph as a search reads it.
export type SearchGraph = GraphInternals & { getScalarValue(address: Address & { readonly sheet: number }): unknown }

interface SearchInternals {
	readonly dependencyGraph: SearchGraph
}

type BasicFind = (
	this: SearchInternals,
	key: unknown,
	range: SearchValues,
	coordinate: string,
	options: { ordering: string; ifNoMatch?: string; returnOccurrence?: string }
) => number
type AdvancedFind = (this: SearchInternals, matcher: (value: unknown) => boolean, range: SearchValues, options?: object) => number

interface SearchPrototype {
	basicFind: BasicFind
	advancedFind: AdvancedFind
}

// A whole range's stored cells as the values a search reads, in the order it reads them (row by row), each with its
// position in the range's values; null where the range is not whole or fills most of what it spans.
export function storedValues(graph: SearchGraph, range: SearchRange): { values: unknown[]; at: number[] } | null {
	const columns = range.end.row === Number.POSITIVE_INFINITY
	const endRow = range.effectiveEndRow(graph)
	const endCol = range.effectiveEndColumn(graph)
	const width = endCol - range.start.col + 1
	const height = endRow - range.start.row + 1
	let storage: Storage

	try {
		storage = graph.addressMapping.getStrategyForSheetOrThrow(range.sheet)
	} catch {
		return null
	}

	const found: { address: Address; at: number }[] = []

	const at = (row: number, col: number): number => (row - range.start.row) * width + (col - range.start.col)

	for (const address of storedIn(storage, range, columns ? endRow : endCol, columns, columns ? endCol : endRow)) {
		found.push({ address, at: at(address.row, address.col) })
	}

	// Value cells held apart (providedCells.ts).
	const held = providedSheet(graph.addressMapping, range.sheet)
	const visit = (row: number, col: number): void => {
		found.push({ address: { row, col }, at: at(row, col) })
	}

	if (columns) held?.forEachIn(0, endRow, range.start.col, endCol, visit)
	else held?.forEachIn(range.start.row, endRow, 0, endCol, visit)

	// Most of the range filled: reading it whole costs no more.
	if (found.length * 4 > width * height) return null

	let sorted = true

	for (let k = 1; k < found.length && sorted; k++) sorted = (found[k - 1] as { at: number }).at < (found[k] as { at: number }).at

	if (!sorted) found.sort((a, b) => a.at - b.at)

	return {
		values: found.map(entry => graph.getScalarValue({ sheet: range.sheet, ...entry.address })),
		at: found.map(entry => entry.at)
	}
}

// The row (`across`) or column a range spans, its cells read one by one.
function rangeVector(graph: SearchGraph, range: SearchRange, across: boolean): Vector {
	const { sheet, start } = range
	const first = across ? start.col : start.row
	const last = across ? range.effectiveEndColumn(graph) : range.effectiveEndRow(graph)

	return {
		length: Math.max(0, last - first + 1),
		at: index =>
			graph.getScalarValue(
				across ? { sheet, row: start.row, col: first + index } : { sheet, row: first + index, col: start.col }
			) as PluginScalar,
		filled: () => filledEnd(graph as unknown as Graph, sheet, across ? start.row : start.col, across) - first
	}
}

// Searches (VLOOKUP, HLOOKUP, MATCH, XLOOKUP) through a whole column or row that reaches far past its cells read the
// cells stored there, not every address to the end: a match among them is where the full read finds it, empty cells
// never match a key that is not empty, and an unordered search for the nearest value skips them. A sorted search (VLOOKUP
// and HLOOKUP with range_lookup TRUE, MATCH with match_type 1 or -1, XLOOKUP's binary ones) and one for the nearest value
// are functions/values.ts's: the engine compared across classes, numbers before text, so a number among the text of a
// sorted row ended its search early, and text by its code units.
function installSparseSearch(prototype: SearchPrototype): void {
	const basic = prototype.basicFind
	const advanced = prototype.advancedFind

	prototype.basicFind = function (key, range, coordinate, options) {
		const whole = range.range
		const searched = key === EmptyValue ? null : lookupValue(key as PluginScalar)

		const mode = options.ifNoMatch === "returnLowerBound" ? -1 : options.ifNoMatch === "returnUpperBound" ? 1 : 0

		if (searched !== null && options.ordering !== "none") {
			const values = whole === undefined ? null : rangeVector(this.dependencyGraph, whole, coordinate === "col")

			return sortedIndex(
				values ?? arrayVector(range.valuesFromTopLeftCorner() as PluginScalar[]),
				searched,
				options.ordering === "desc",
				mode
			)
		}

		if (searched !== null && mode !== 0) {
			const fromEnd = options.returnOccurrence === "last"
			const stored = whole === undefined || whole.isFinite() ? null : storedValues(this.dependencyGraph, whole)

			if (stored !== null) return stored.at[nearestIndex(arrayVector(stored.values as PluginScalar[]), searched, mode, fromEnd)] ?? -1

			const values = whole === undefined ? null : rangeVector(this.dependencyGraph, whole, coordinate === "col")

			return nearestIndex(values ?? arrayVector(range.valuesFromTopLeftCorner() as PluginScalar[]), searched, mode, fromEnd)
		}

		if (whole === undefined || whole.isFinite() || options.ordering !== "none" || key === EmptyValue)
			return basic.call(this, key, range, coordinate, options)

		const stored = storedValues(this.dependencyGraph, whole)

		if (stored === null) return basic.call(this, key, range, coordinate, options)

		const found = basic.call(this, key, { valuesFromTopLeftCorner: () => stored.values }, coordinate, options)

		return found < 0 ? found : (stored.at[found] ?? -1)
	}

	prototype.advancedFind = function (matcher, range, options) {
		const whole = range.range

		if (whole === undefined || whole.isFinite() || matcher(EmptyValue)) return advanced.call(this, matcher, range, options)

		const stored = storedValues(this.dependencyGraph, whole)

		if (stored === null) return advanced.call(this, matcher, range, options)

		const found = advanced.call(this, matcher, { valuesFromTopLeftCorner: () => stored.values }, options)

		return found < 0 ? found : (stored.at[found] ?? -1)
	}
}

interface ReadRange {
	readonly range?: SearchRange
	readonly dependencyGraph: { getCellValue(address: Address & { readonly sheet: number }): unknown }
	readonly data: unknown[][]
	width(): number
	height(): number
}

type Xlookup = (this: unknown, key: unknown, lookup: ReadRange, read: ReadRange, ...rest: unknown[]) => unknown

// XLOOKUP's result row read alone from a vertical return range (a whole column's too): the engine reads the range's
// every row for the one it returns, each call.
function installRowRead(prototype: { doXlookup: Xlookup }): void {
	const xlookup = prototype.doXlookup

	prototype.doXlookup = function (key, lookup, read, ...rest) {
		const whole = read.range

		if (whole === undefined || lookup.width() !== 1 || read.height() !== lookup.height())
			return xlookup.call(this, key, lookup, read, ...rest)

		const rowAt = (index: number): unknown[] =>
			Array.from({ length: read.width() }, (_, col) => {
				const value = read.dependencyGraph.getCellValue({
					sheet: whole.sheet,
					row: whole.start.row + index,
					col: whole.start.col + col
				})

				return value instanceof SimpleRangeValue ? read.data[index]?.[col] : value
			})
		const rows = new Proxy([] as unknown[][], {
			get: (target, property, receiver) =>
				typeof property === "string" && /^\d+$/.test(property) ? rowAt(Number(property)) : Reflect.get(target, property, receiver)
		})

		return xlookup.call(this, key, lookup, Object.create(read, { data: { get: () => rows } }) as ReadRange, ...rest)
	}
}

// The ends in force for the engine calculating now (FormulaEngine sets them around every call into it).
let active: WholeRanges | null = null

export function withWholeRanges<T>(ranges: WholeRanges | null, work: () => T): T {
	const previous = active

	active = ranges

	try {
		return work()
	} finally {
		active = previous
	}
}

// One past the last filled cell of a sheet's column (`across`: row), or more; infinite outside an engine's work.
export function filledEnd(graph: Graph, sheet: number, line: number, across: boolean): number {
	return active === null ? Number.POSITIVE_INFINITY : active.filledEnd(graph, sheet, line, across)
}

// The engine set a value in a block of cells: a formula calculated, an array's every cell (WholeRanges.written has the
// cells given to the engine alone).
export function valuesSet(sheet: number, top: number, left: number, bottom: number, right: number): void {
	active?.filledTo(sheet, top, left, bottom, right)
}

let installed = false

interface GraphRangeVertex {
	idInGraph?: number
	bruteForce: boolean
}

interface GraphInternals {
	readonly addressMapping: { getStrategyForSheetOrThrow(sheet: number): Storage }
	readonly rangeMapping: { addOrUpdateVertex(vertex: GraphRangeVertex): void }
	readonly arrayMapping: { getArray(range: unknown): unknown }
	readonly graph: {
		addNodeIfNotExists(vertex: unknown): void
		addEdge(from: unknown, to: unknown): void
		markNodeAsInfiniteRange(id: number): void
	}
	getRange(start: Address, end: Address): GraphRangeVertex | undefined
	fetchCellOrCreateEmpty(address: Address & { readonly sheet: number }): { vertex: unknown; id?: number }
}

type ProcessDependencies = (this: GraphInternals, dependencies: unknown[], end: { idInGraph?: number }) => void

// The stored cells of a whole-column (whole-row) range up to its end, in its columns (rows) up to `acrossEnd`.
function* storedIn(
	storage: Storage,
	range: WholeRange,
	end: number,
	columns: boolean,
	acrossEnd = columns ? range.end.col : range.end.row
): Generator<Address> {
	const mapping = storage.mapping

	if (mapping instanceof Map) {
		for (const [col, rows] of mapping as Map<number, unknown>) {
			if (!(rows instanceof Map)) continue
			if (columns ? col < range.start.col || col > acrossEnd : col > end) continue

			for (const row of rows.keys() as Iterable<number>) {
				if (columns ? row <= end : row >= range.start.row && row <= acrossEnd) yield { row, col }
			}
		}

		return
	}

	if (!Array.isArray(mapping)) return

	const [first, last] = columns ? [0, Math.min(end, mapping.length - 1)] : [range.start.row, Math.min(acrossEnd, mapping.length - 1)]

	for (let row = first; row <= last; row++) {
		const line: unknown = mapping[row]

		if (!Array.isArray(line)) continue

		const [from, to] = columns ? [range.start.col, Math.min(acrossEnd, line.length - 1)] : [0, Math.min(end, line.length - 1)]

		for (let col = from; col <= to; col++) if (line[col] !== undefined) yield { row, col }
	}
}

type EffectiveExtent = (this: WholeRange, graph: Graph) => number

interface BlockPrototype {
	effectiveHeight?: EffectiveExtent
	effectiveEndRow?: EffectiveExtent
	isFinite?: (this: WholeRange) => boolean
}

// Formulas being evaluated now (the engine's evaluateAstToCellValue, nested): a block is cut short only while one
// reads it. What the engine does to its graph (rows inserted into a block join every address added) reads it whole.
let evaluating = 0

// Whether a range is a block read cut short now (a whole range's end is infinite: never one): one past
// MAX_RANGE_CELLS, or a smaller one of more than one row spanning the rows of such a block of its sheet.
function cut(range: WholeRange, graph: Graph): boolean {
	if (evaluating === 0 || active === null) return false

	const rows = range.end.row - range.start.row + 1
	const cols = range.end.col - range.start.col + 1

	if (!Number.isFinite(rows) || !Number.isFinite(cols)) return false

	return rows * cols > MAX_RANGE_CELLS || (rows > 1 && active.spansHuge(graph, range))
}

function installBlocks(prototype: BlockPrototype): void {
	if (typeof prototype.isFinite !== "function" || typeof prototype.effectiveEndRow !== "function")
		throw new Error("spreadsheet: no engine block range")

	prototype.effectiveEndRow = function (graph) {
		return active === null || !cut(this, graph) ? this.end.row : this.start.row + active.blockRows(graph, this) - 1
	}
	prototype.effectiveHeight = function (graph) {
		return active === null || !cut(this, graph) ? this.end.row - this.start.row + 1 : active.blockRows(graph, this)
	}
	// What reads a block's size as Excel counts it (functions/plugin.ts) knows the smaller ones cut short too.
	cutBlocksBy((graph, range) => active !== null && evaluating > 0 && active.spansHuge(graph as Graph, range as WholeRange))
}

// Ends the engine's whole-column and whole-row ranges as above. Its range classes are not exported: they are found
// from the ranges of a throwaway engine, and their extent methods replaced once (HyperFormula is pinned exactly).
export function installWholeRanges(licenseKey: string): void {
	if (installed) return

	installed = true

	const probe = HyperFormula.buildFromArray([[], [null, null, "=SUM(1:1)"], [null, "=SUM(A:A)", "=D4"]], { licenseKey })

	try {
		const graphPrototype = Object.getPrototypeOf(probe.dependencyGraph) as { processCellDependencies: ProcessDependencies }
		const process = graphPrototype.processCellDependencies
		let RangeVertex: (new (range: WholeRange) => GraphRangeVertex) | null = null

		for (const vertex of probe.dependencyGraph.graph.getInfiniteRanges()) {
			RangeVertex = (vertex as object).constructor as new (range: WholeRange) => GraphRangeVertex

			break
		}

		const Vertex = RangeVertex

		// A whole-column (whole-row) range reads the cells stored in it, not every address to its end: HyperFormula
		// would make an empty cell of each (a million for a column a cell in the last row ends), and walk them again for
		// every formula reading the range. A cell written into it later is joined to it as it is written (the engine's
		// correctInfiniteRangesDependency), so the empty addresses need no vertex.
		if (Vertex !== null) {
			const joined = new WeakSet<GraphRangeVertex>()

			graphPrototype.processCellDependencies = function (dependencies, endVertex) {
				const rest: unknown[] = []
				const endId = endVertex.idInGraph

				for (const dependency of dependencies) {
					const range = dependency as Partial<WholeRange> & {
						isFinite?: () => boolean
						effectiveEndRow?: (graph: unknown) => number
						effectiveEndColumn?: (graph: unknown) => number
					}

					if (
						endId === undefined ||
						typeof range.isFinite !== "function" ||
						range.isFinite() ||
						range.start === undefined ||
						range.end === undefined ||
						range.sheet === undefined
					) {
						rest.push(dependency)

						continue
					}

					const whole = range as WholeRange
					const columns = whole.end.row === Number.POSITIVE_INFINITY
					let vertex = this.getRange(whole.start, whole.end)

					if (vertex === undefined) {
						vertex = new Vertex(whole)
						this.rangeMapping.addOrUpdateVertex(vertex)
					}

					this.graph.addNodeIfNotExists(vertex)

					const id = vertex.idInGraph

					if (id === undefined) throw new Error("spreadsheet: a range vertex is not in the graph")

					this.graph.markNodeAsInfiniteRange(id)

					if (!joined.has(vertex)) {
						joined.add(vertex)
						vertex.bruteForce = true

						const array = this.arrayMapping.getArray(whole)

						if (array !== undefined) {
							this.graph.addEdge(array, id)
						} else {
							const end = columns ? (range.effectiveEndRow?.(this) ?? -1) : (range.effectiveEndColumn?.(this) ?? -1)
							const storage = this.addressMapping.getStrategyForSheetOrThrow(whole.sheet)

							for (const address of storedIn(storage, whole, end, columns)) {
								const cell = this.fetchCellOrCreateEmpty({ sheet: whole.sheet, ...address })

								this.graph.addEdge(cell.id ?? cell.vertex, id)
							}
						}
					}

					this.graph.addEdge(id, endId)
				}

				if (rest.length > 0) process.call(this, rest, endVertex)
			}
		}

		const evaluator = Object.getPrototypeOf(probe.evaluator) as {
			evaluateAstToCellValue?: (this: unknown, ...args: unknown[]) => unknown
		}
		const evaluate = evaluator.evaluateAstToCellValue

		if (typeof evaluate !== "function") throw new Error("spreadsheet: no engine evaluator")

		evaluator.evaluateAstToCellValue = function (...args) {
			evaluating++

			try {
				return evaluate.apply(this, args)
			} finally {
				evaluating--
			}
		}

		installSparseSearch(Object.getPrototypeOf(Object.getPrototypeOf(probe.columnSearch)) as SearchPrototype)

		const lookups = HyperFormula.getFunctionPlugin("XLOOKUP")?.prototype as { doXlookup?: Xlookup } | undefined

		if (lookups?.doXlookup !== undefined) installRowRead(lookups as { doXlookup: Xlookup })

		let blocks = false

		for (const vertex of probe.dependencyGraph.graph.getInfiniteRanges()) {
			const range = (vertex as { range?: WholeRange }).range

			if (range === undefined) continue

			// The finite block class the whole-range classes extend: a block past MAX_RANGE_CELLS read as blockRead.
			if (!blocks) {
				blocks = true
				installBlocks(Object.getPrototypeOf(Object.getPrototypeOf(range)) as BlockPrototype)
			}

			const prototype = Object.getPrototypeOf(range) as {
				effectiveHeight?: EffectiveExtent
				effectiveWidth?: EffectiveExtent
				effectiveEndRow?: EffectiveExtent
				effectiveEndColumn?: EffectiveExtent
			}

			if (range.end.row === Number.POSITIVE_INFINITY) {
				prototype.effectiveHeight = function (graph) {
					return active === null ? graph.getSheetHeight(this.sheet) : active.height(graph, this)
				}
				prototype.effectiveWidth = function (graph) {
					return active === null ? this.end.col - this.start.col + 1 : active.across(graph, this, true)
				}
				prototype.effectiveEndColumn = function (graph) {
					return active === null ? this.end.col : this.start.col + active.across(graph, this, true) - 1
				}
			} else if (range.end.col === Number.POSITIVE_INFINITY) {
				prototype.effectiveWidth = function (graph) {
					return active === null ? graph.getSheetWidth(this.sheet) : active.width(graph, this)
				}
				prototype.effectiveHeight = function (graph) {
					return active === null ? this.end.row - this.start.row + 1 : active.across(graph, this, false)
				}
				prototype.effectiveEndRow = function (graph) {
					return active === null ? this.end.row : this.start.row + active.across(graph, this, false) - 1
				}
			}
		}

		// A reference to an empty cell holds the engine's empty-cell vertex there.
		emptyPrototype = Object.getPrototypeOf(probe.dependencyGraph.addressMapping.getCell({ sheet: 0, row: 3, col: 3 }) ?? {}) as object
	} finally {
		probe.destroy()
	}
}
