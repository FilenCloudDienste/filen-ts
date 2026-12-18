// What COUNTIF, COUNTIFS, SUMIF, SUMIFS, AVERAGEIF, AVERAGEIFS, MAXIFS and MINIFS (functions/criteria.ts) keep between
// calls. A column of n SUMIF(B:B,Bn,C:C) reads its ranges n times at each recalculation, though few criteria differ:
// the calls over one set of ranges (a group) keep their results by function and criteria, and from the group's second
// call its ranges' values, read once into one array each, so later calls neither read the graph nor copy the ranges
// again (a range's `data` builds a row array per row at every call). A group lives until a value in one of its ranges
// changes: the engine reports every value it sets, recalculated or typed, to its column search, whose hooks
// (exactSearch.ts) report it here, and a change of the sheets' structure (rows, columns, sheets moved) advances the
// engine's transformation version, which drops them all. Within one recalculation every cell a range covers is
// calculated before what reads the range, so what a group holds stays true until the next change reported.

export interface CriteriaGraph {
	readonly lazilyTransformingAstService: { version(): number }
	// A sheet formulas name that the workbook does not hold (yet): its cells read #REF! until it is added, which no
	// value change reports.
	isPlaceholder(sheet: number): boolean
	getScalarValue(address: { readonly sheet: number; readonly row: number; readonly col: number }): unknown
}

// A range a group reads: its top-left cell, its size, and its values row by row once read (null until then).
interface Area {
	readonly sheet: number
	readonly top: number
	readonly left: number
	readonly height: number
	readonly width: number
	values: unknown[] | null
}

export interface CriteriaGroup {
	readonly areas: readonly Area[]
	// The area each operand of a call reads (COUNTIF reads one range as both values and condition).
	readonly slots: readonly number[]
	// Whether a call read the group before this one: the values are read into arrays from the second call on (a range
	// read once, as a running COUNTIF($A$1:A2,A2) reads each, is not worth its copy).
	again: boolean
	results: Map<string, number> | null
}

interface Registry {
	version: number
	// By ranges, least recently read first.
	readonly groups: Map<string, CriteriaGroup>
	// The values the groups' arrays hold in all.
	cells: number
}

// A range read in its group, as a call gives it.
export interface CriteriaRange {
	readonly sheet: number
	readonly top: number
	readonly left: number
	readonly height: number
	readonly width: number
}

// The groups kept per engine: enough for a workbook's criteria tables, few enough that a value set checks them all
// cheaply.
const MAX_GROUPS = 32

// The results kept per group, past which it starts again.
const MAX_RESULTS = 65_536

// The values the arrays of one engine's groups hold at most (16 MB of references): past it a range is read from the
// graph at each call, as a large block is.
const MAX_CELLS = 2_097_152

// Ranges smaller than this are read from the graph faster than they are copied.
const MIN_CELLS = 32

// By engine (its dependency graph), from the first value it reports: an engine that reports none (its column search
// is not ColumnBinarySearch) keeps nothing.
const registries = new WeakMap<object, Registry>()

function dropGroup(registry: Registry, key: string, group: CriteriaGroup): void {
	registry.groups.delete(key)

	for (const area of group.areas) {
		if (area.values !== null) registry.cells -= area.values.length
	}
}

// A value set over the block from (top, left) to (bottom, right): the groups reading any of it are dropped.
export function criteriaValuesSet(graph: object, sheet: number, top: number, left: number, bottom: number, right: number): void {
	const registry = registries.get(graph)

	if (registry === undefined) {
		registries.set(graph, { version: (graph as CriteriaGraph).lazilyTransformingAstService.version(), groups: new Map(), cells: 0 })

		return
	}

	if (registry.groups.size === 0) return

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
}

// Forgets every group of an engine: its values changed where no change reports them (a circle iterating, cells moved).
export function forgetCriteria(graph: object): void {
	const registry = registries.get(graph)

	if (registry === undefined) return

	registry.groups.clear()
	registry.cells = 0
}

// The group of a call reading `ranges`, made on its first call; null where the engine keeps none or a range is on a
// sheet not added yet.
export function criteriaGroup(graph: CriteriaGraph, ranges: readonly CriteriaRange[]): CriteriaGroup | null {
	const registry = registries.get(graph)

	if (registry === undefined) return null

	const version = graph.lazilyTransformingAstService.version()

	if (version !== registry.version) {
		registry.groups.clear()
		registry.cells = 0
		registry.version = version
	}

	let key = ""

	for (const range of ranges) {
		if (graph.isPlaceholder(range.sheet)) return null

		key += `${String(range.sheet)}:${String(range.top)}:${String(range.left)}:${String(range.height)}:${String(range.width)};`
	}

	const groups = registry.groups
	const found = groups.get(key)

	if (found !== undefined) {
		groups.delete(key)
		groups.set(key, found)
		found.again = true

		return found
	}

	if (groups.size >= MAX_GROUPS) {
		const oldest = groups.entries().next()

		if (oldest.done !== true) dropGroup(registry, oldest.value[0], oldest.value[1])
	}

	const areas: Area[] = []
	const slots: number[] = []

	for (const range of ranges) {
		let slot = areas.findIndex(
			area =>
				area.sheet === range.sheet &&
				area.top === range.top &&
				area.left === range.left &&
				area.height === range.height &&
				area.width === range.width
		)

		if (slot === -1) {
			slot = areas.length
			areas.push({ sheet: range.sheet, top: range.top, left: range.left, height: range.height, width: range.width, values: null })
		}

		slots.push(slot)
	}

	const group: CriteriaGroup = { areas, slots, again: false, results: null }

	groups.set(key, group)

	return group
}

// The values of a group's operand row by row, read once from the group's second call; null where it is read from the
// graph (the first call, a small range, or one past what the engine's groups may hold).
export function criteriaValues(graph: CriteriaGraph, group: CriteriaGroup, operand: number): readonly unknown[] | null {
	const area = group.areas[group.slots[operand] ?? -1]

	if (area === undefined) return null
	if (area.values !== null) return area.values

	const registry = registries.get(graph)
	const count = area.height * area.width

	if (!group.again || registry === undefined || count < MIN_CELLS || registry.cells + count > MAX_CELLS) return null

	const values: unknown[] = []
	const { sheet, top, left, height, width } = area

	for (let row = 0; row < height; row++) {
		for (let col = 0; col < width; col++) values.push(graph.getScalarValue({ sheet, row: top + row, col: left + col }))
	}

	area.values = values
	registry.cells += count

	return values
}

export function criteriaResult(group: CriteriaGroup, key: string): number | undefined {
	return group.results?.get(key)
}

export function keepCriteriaResult(group: CriteriaGroup, key: string, result: number): void {
	if (group.results === null || group.results.size >= MAX_RESULTS) group.results = new Map()

	group.results.set(key, result)
}
