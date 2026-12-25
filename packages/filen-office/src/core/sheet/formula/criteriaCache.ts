import { CellError } from "hyperformula"
import { rawNumber, type PluginScalar } from "./functions/plugin"

// What COUNTIF, COUNTIFS, SUMIF, SUMIFS, AVERAGEIF, AVERAGEIFS, MAXIFS and MINIFS (functions/criteria.ts) keep between
// calls. A column of n SUMIF(B:B,Bn,C:C) reads its ranges n times at each recalculation. The calls over one set of ranges
// (a group) keep their results by function and criteria, for a column whose criteria repeat. The ranges starting at one
// cell and of one width (columns), whatever their heights, share one array of their values, and an index of those by the
// value an equality criterion finds: a column with a criterion of its own in each row, or a running
// COUNTIF($A$1:A2,A2), finds its cells there instead of comparing them all at each call.
//
// The engine reports every value it sets, recalculated or typed, to its column search, whose hooks (exactSearch.ts)
// report it here: a group reading it is dropped, columns holding it are cut back to the rows above it. A change of the
// sheets' structure (rows, columns, sheets moved) advances the engine's transformation version, which drops everything.
// Within one recalculation every cell a range covers is calculated before what reads the range, but not those below it:
// columns are read only as far down as the range of the call, so what they hold stays true until the next change
// reported.
// RANK, PERCENTRANK, PERCENTILE, QUARTILE and their variants, MEDIAN, LARGE and SMALL (functions/statistics.ts
// sortedNumbers) read one range in the same way: its group keeps the range's numbers in order.

export interface CriteriaGraph {
	readonly lazilyTransformingAstService: { version(): number }
	// A sheet formulas name that the workbook does not hold (yet): its cells read #REF! until it is added, which no
	// value change reports.
	isPlaceholder(sheet: number): boolean
	getScalarValue(address: { readonly sheet: number; readonly row: number; readonly col: number }): unknown
}

// A range read in its group, as a call gives it.
export interface CriteriaRange {
	readonly sheet: number
	readonly top: number
	readonly left: number
	readonly height: number
	readonly width: number
}

// A range a group reads, and the columns it is the top of; null for a small range, read from the graph.
interface Area extends CriteriaRange {
	readonly columns: Columns | null
}

export interface CriteriaGroup {
	readonly areas: readonly Area[]
	// The area each operand of a call reads (COUNTIF reads one range as both values and condition).
	readonly slots: readonly number[]
	results: Map<string, number> | null
	// The numbers of a group of one range in ascending order, or the range's first error; undefined before the first call
	// that wants them, null until they are read.
	numbers: Float64Array | CellError | null | undefined
}

// The key an equality criterion finds a cell's value by, undefined for one none finds.
export type KeyOf = (value: unknown) => unknown

// The positions (row by row) of the values `length` cells hold, by their key: the one it has, or all of them ascending.
interface Index {
	readonly keyOf: KeyOf
	readonly positions: Map<unknown, number | number[]>
	length: number
	credit: number
}

// The first `count` of `positions` are in the range of the call.
export interface Positions {
	readonly positions: readonly number[]
	readonly count: number
}

// The values below and right of a cell, `width` wide, row by row as far down as calls had them read, with their indexes.
// Both are extended once the cells calls read (compared) without them, their credit, are as many as they lack: a range
// read once is not worth its copy, and one that grows between its reads is copied at no more than twice what is read.
interface Columns {
	readonly key: string
	readonly sheet: number
	readonly top: number
	readonly left: number
	readonly width: number
	readonly values: unknown[]
	readonly indexes: Index[]
	// The groups kept that read them.
	groups: number
	// The rows the calls reached since the last change in them.
	read: number
	credit: number
}

// The columns of a sheet from the first to the last that groups read.
interface Span {
	left: number
	right: number
}

interface Registry {
	version: number
	// By sheet, over all groups since the last clear: the values set outside them, most of a recalculation's, are none
	// of what is kept.
	readonly spans: Map<number, Span>
	// By ranges, least recently read first.
	readonly groups: Map<string, CriteriaGroup>
	// By Columns.key, those no group kept reads in the order their last group was dropped.
	readonly columns: Map<string, Columns>
	// What the columns hold in all, as MAX_CELLS counts it.
	cells: number
}

// The groups and columns kept per engine: enough for a workbook's criteria tables, few enough that a value set checks
// them all cheaply. The columns the groups read are kept whatever their number.
const MAX_GROUPS = 32
const MAX_COLUMNS = 128

// The results kept per group, past which it starts again.
const MAX_RESULTS = 65_536

// The values the columns of one engine hold at most (16 MB of references), their indexes counted: past it a range is read
// from the graph at each call, as a large block is.
const MAX_CELLS = 2_097_152

// What an index takes, in values: each key its entry, its text and its list, each cell its position.
const KEY_CELLS = 12
const POSITION_CELLS = 2

// The positions up to which a key's list is copied to grow, not pushed to: a push makes room for 16 more, which the
// lists of many keys on a few cells each would leave empty.
const MAX_COPIED = 16

// Ranges smaller than this are read from the graph faster than they are copied.
const MIN_CELLS = 32

// By engine (its dependency graph), from the first value it reports: an engine that reports none (its column search
// is not ColumnBinarySearch) keeps nothing.
const registries = new WeakMap<object, Registry>()

// What an index takes, as MAX_CELLS counts it.
function indexCells({ positions, length }: Index): number {
	return positions.size * KEY_CELLS + length * POSITION_CELLS
}

function dropColumns(registry: Registry, columns: Columns): void {
	registry.columns.delete(columns.key)
	registry.cells -= columns.values.length

	for (const index of columns.indexes) registry.cells -= indexCells(index)
}

// Drops a group, whose columns stay for the ranges to come that start at their cell.
function dropGroup(registry: Registry, key: string, group: CriteriaGroup): void {
	registry.groups.delete(key)

	for (const { columns } of group.areas) {
		if (columns === null || --columns.groups > 0) continue

		registry.columns.delete(columns.key)
		registry.columns.set(columns.key, columns)
	}

	if (group.numbers instanceof Float64Array) registry.cells -= group.numbers.length
}

// The columns longest without a group reading them, which make way for others; undefined where there are none. Those
// the groups read stay: a table's calls read its groups in turn, and each would drop what the next one reads.
function spareColumns(registry: Registry): Columns | undefined {
	for (const columns of registry.columns.values()) if (columns.groups === 0) return columns

	return undefined
}

// Empties the indexes of the first columns with any; false where none has.
function dropIndexes(registry: Registry): boolean {
	for (const { indexes } of registry.columns.values()) {
		let cells = 0

		for (const index of indexes) {
			cells += indexCells(index)
			index.positions.clear()
			index.length = 0
		}

		registry.cells -= cells

		if (cells > 0) return true
	}

	return false
}

// Cuts columns back to the rows above `row`, one of them changed: what calls read of them so far counts for nothing.
function cutColumns(registry: Registry, columns: Columns, row: number): void {
	if (row >= columns.read) return

	const { values, indexes } = columns
	const length = row * columns.width

	for (const index of indexes) {
		index.credit = 0

		if (index.length <= length) continue

		registry.cells -= indexCells(index)

		if (length === 0) index.positions.clear()
		else {
			// Each position is the last of its key's: they ascend.
			for (let at = index.length - 1; at >= length; at--) {
				const key = index.keyOf(values[at])
				const held = index.positions.get(key)

				if (typeof held === "object" && held.length > 1) held.pop()
				else index.positions.delete(key)
			}
		}

		index.length = length
		registry.cells += indexCells(index)
	}

	if (values.length > length) {
		registry.cells -= values.length - length
		values.length = length
	}

	columns.read = row
	columns.credit = 0
}

function clear(registry: Registry): void {
	registry.spans.clear()
	registry.groups.clear()
	registry.columns.clear()
	registry.cells = 0
}

// A value set over the block from (top, left) to (bottom, right): the groups reading any of it are dropped, the columns
// holding any cut back above it.
export function criteriaValuesSet(graph: object, sheet: number, top: number, left: number, bottom: number, right: number): void {
	const registry = registries.get(graph)

	if (registry === undefined) {
		const version = (graph as CriteriaGraph).lazilyTransformingAstService.version()

		registries.set(graph, { version, spans: new Map(), groups: new Map(), columns: new Map(), cells: 0 })

		return
	}

	const span = registry.spans.get(sheet)

	if (span === undefined || right < span.left || span.right < left) return

	for (const [key, group] of registry.groups) {
		for (const area of group.areas) {
			if (
				area.sheet === sheet &&
				area.top <= bottom &&
				top < area.top + area.height &&
				area.left <= right &&
				left < area.left + area.width
			) {
				dropGroup(registry, key, group)

				break
			}
		}
	}

	for (const columns of registry.columns.values()) {
		if (columns.sheet === sheet && columns.top <= bottom && columns.left <= right && left < columns.left + columns.width)
			cutColumns(registry, columns, Math.max(top - columns.top, 0))
	}
}

// Forgets what is kept of an engine: its values changed where no change reports them (a circle iterating, cells moved).
export function forgetCriteria(graph: object): void {
	const registry = registries.get(graph)

	if (registry !== undefined) clear(registry)
}

// The group of a call reading `ranges`, made on its first call; null where the engine keeps none or a range is on a
// sheet not added yet.
export function criteriaGroup(graph: CriteriaGraph, ranges: readonly CriteriaRange[]): CriteriaGroup | null {
	const registry = registries.get(graph)

	if (registry === undefined) return null

	const version = graph.lazilyTransformingAstService.version()

	if (version !== registry.version) {
		clear(registry)
		registry.version = version
	}

	const columnKeys: string[] = []
	let key = ""

	for (const { sheet, top, left, height, width } of ranges) {
		if (graph.isPlaceholder(sheet)) return null

		const columns = `${String(sheet)}:${String(top)}:${String(left)}:${String(width)}`

		columnKeys.push(columns)
		key += `${columns}:${String(height)};`
	}

	const groups = registry.groups
	const found = groups.get(key)

	if (found !== undefined) {
		groups.delete(key)
		groups.set(key, found)

		return found
	}

	if (groups.size >= MAX_GROUPS) {
		const oldest = groups.entries().next()

		if (oldest.done !== true) dropGroup(registry, oldest.value[0], oldest.value[1])
	}

	const areas: Area[] = []
	const slots: number[] = []

	for (const [operand, { sheet, top, left, height, width }] of ranges.entries()) {
		// The ranges of a call have one size.
		const first = columnKeys.indexOf(columnKeys[operand] ?? "")

		if (first < operand) {
			slots.push(slots[first] ?? 0)

			continue
		}

		const span = registry.spans.get(sheet)

		if (span === undefined) registry.spans.set(sheet, { left, right: left + width - 1 })
		else {
			span.left = Math.min(span.left, left)
			span.right = Math.max(span.right, left + width - 1)
		}

		slots.push(areas.length)
		areas.push({
			sheet,
			top,
			left,
			height,
			width,
			columns: height * width < MIN_CELLS ? null : columnsAt(registry, columnKeys[operand] ?? "", sheet, top, left, width)
		})
	}

	const group: CriteriaGroup = { areas, slots, results: null, numbers: undefined }

	groups.set(key, group)

	return group
}

// The columns of a key for a group reading them, made for the first.
function columnsAt(registry: Registry, key: string, sheet: number, top: number, left: number, width: number): Columns {
	let columns = registry.columns.get(key)

	if (columns === undefined) {
		const spare = registry.columns.size >= MAX_COLUMNS ? spareColumns(registry) : undefined

		if (spare !== undefined) dropColumns(registry, spare)

		columns = { key, sheet, top, left, width, values: [], indexes: [], groups: 0, read: 0, credit: 0 }
		registry.columns.set(key, columns)
	}

	columns.groups++

	return columns
}

// Whether `cells` more fit in MAX_CELLS, the columns no group reads dropped for them, and for values the indexes too:
// some ranges found by index would leave others to the graph, whose cells take several times as long to read.
function room(registry: Registry, cells: number, values: boolean): boolean {
	if (cells > MAX_CELLS) return false

	while (registry.cells + cells > MAX_CELLS) {
		const spare = spareColumns(registry)

		if (spare !== undefined) dropColumns(registry, spare)
		else if (!values || !dropIndexes(registry)) return false
	}

	return true
}

// The values of a group's operand row by row (rows below it may follow), for a call reading `reads` of them; null where
// it reads them from the graph: a small range, one past MAX_CELLS, or one whose calls have not yet read as many cells
// there as its array lacks.
export function criteriaValues(graph: CriteriaGraph, group: CriteriaGroup, operand: number, reads: number): readonly unknown[] | null {
	const registry = registries.get(graph)
	const area = group.areas[group.slots[operand] ?? -1]
	const columns = area?.columns

	if (registry === undefined || area === undefined || columns === null || columns === undefined) return null

	columns.read = Math.max(columns.read, area.height)

	const { sheet, top, left, width, values } = columns
	const from = values.length
	const count = area.height * width

	if (from >= count) return values

	if (columns.credit < count - from || !room(registry, count - from, true)) {
		columns.credit += reads

		return null
	}

	for (let at = from; at < count; at++)
		values.push(graph.getScalarValue({ sheet, row: top + Math.floor(at / width), col: left + (at % width) }))

	columns.credit -= count - from
	registry.cells += count - from

	return values
}

// The numbers of a range in ascending order (text, logical values and empty cells left out), or its first error row by
// row, read once from the second call over it; null where the caller reads the range itself (as criteriaValues). Not to
// be changed by the caller.
export function criteriaNumbers(graph: CriteriaGraph, range: CriteriaRange): Float64Array | CellError | null {
	const count = range.height * range.width

	if (count < MIN_CELLS) return null

	const group = criteriaGroup(graph, [range])

	if (group === null) return null

	const known = group.numbers

	if (known !== null && known !== undefined) return known

	const registry = registries.get(graph)

	if (known === undefined || registry === undefined || !room(registry, count, true)) {
		group.numbers = null

		return null
	}

	const numbers = new Float64Array(count)
	const { sheet, top, left, height, width } = range
	let found = 0

	for (let row = 0; row < height; row++) {
		for (let col = 0; col < width; col++) {
			const value = graph.getScalarValue({ sheet, row: top + row, col: left + col })

			if (value instanceof CellError) {
				group.numbers = value

				return value
			}

			const number = rawNumber(value as PluginScalar)

			if (number !== undefined) numbers[found++] = number
		}
	}

	group.numbers = (found === count ? numbers : numbers.slice(0, found)).sort()
	registry.cells += found

	return group.numbers
}

// Where a group's operand holds a value whose key (`keyOf`) is one of `keys`, from the index of its values by that key;
// null where it has none (yet), and the call compares every cell.
export function criteriaPositions(
	graph: CriteriaGraph,
	group: CriteriaGroup,
	operand: number,
	keyOf: KeyOf,
	keys: readonly unknown[]
): Positions | null {
	const registry = registries.get(graph)
	const area = group.areas[group.slots[operand] ?? -1]
	const columns = area?.columns

	if (registry === undefined || area === undefined || columns === null || columns === undefined) return null

	columns.read = Math.max(columns.read, area.height)

	const count = area.height * area.width
	let index = columns.indexes.find(known => known.keyOf === keyOf)

	if (index === undefined) {
		// Without the values there is no index either: the first call over a range makes none.
		if (columns.credit < count - columns.values.length) return null

		index = { keyOf, positions: new Map(), length: 0, credit: columns.credit }
		columns.indexes.push(index)
	}

	const { positions } = index

	if (index.length < count) {
		const values = index.credit < count - index.length ? null : criteriaValues(graph, group, operand, 0)
		// Reading the values may have emptied the index for them.
		const missing = count - index.length

		if (values === null || index.credit < missing || !room(registry, missing * (KEY_CELLS + POSITION_CELLS), false)) {
			index.credit += count

			return null
		}

		registry.cells -= indexCells(index)

		for (let at = index.length; at < count; at++) {
			const key = keyOf(values[at])

			if (key === undefined) continue

			const held = positions.get(key)

			if (held === undefined) positions.set(key, at)
			else if (typeof held === "number") positions.set(key, [held, at])
			else if (held.length < MAX_COPIED) positions.set(key, held.concat(at))
			else held.push(at)
		}

		index.length = count
		index.credit -= missing
		registry.cells += indexCells(index)
	}

	const found = keys.flatMap(key => {
		const held = positions.get(key)

		return held === undefined ? [] : [typeof held === "number" ? [held] : held]
	})
	const [first = [], ...others] = found
	const all = others.length === 0 ? first : found.flat().sort((left, right) => left - right)

	return { positions: all, count: countBelow(all, count) }
}

// How many of `positions` (ascending) are below `end`.
function countBelow(positions: readonly number[], end: number): number {
	let low = 0
	let high = positions.length

	if (high === 0 || (positions[high - 1] ?? 0) < end) return high

	while (low < high) {
		const middle = (low + high) >> 1

		if ((positions[middle] ?? 0) < end) low = middle + 1
		else high = middle
	}

	return low
}

export function criteriaResult(group: CriteriaGroup, key: string): number | undefined {
	return group.results?.get(key)
}

export function keepCriteriaResult(group: CriteriaGroup, key: string, result: number): void {
	if (group.results === null || group.results.size >= MAX_RESULTS) group.results = new Map()

	group.results.set(key, result)
}
