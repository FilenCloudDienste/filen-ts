import { HyperFormula, SimpleRangeValue } from "hyperformula"
import { criteriaValuesSet, forgetCriteria } from "./criteriaCache"
import { newCalculation, rawValue } from "./functions/plugin"
import { storedValues, valuesSet, type SearchGraph, type SearchRange } from "./wholeRanges"

// The engine's exact search (VLOOKUP, HLOOKUP, MATCH and XLOOKUP without wildcards) folds accents whatever its
// configuration says ("résumé" finds "resume"), where Excel compares text without case only, and builds an
// accent-stripped copy of every value searched at each call. Here text compares by its lower case alone, value by
// value, without the copy. The key as given is kept for the search (the engine hands on only its folded form).
//
// Each such search read its whole range at every call, so n lookups into one range of n rows cost n² reads, at build
// and again at every edit of the range (every lookup into it is recalculated). A range searched again is indexed
// instead: its values by their compared form, to the first (or last) position holding each, so a search reads one
// entry. An index lives until a value in its range changes: the engine reports every value it sets, recalculated or
// typed, to its column search (the hooks ColumnIndex keeps in step through), and a change of the sheets' structure
// (rows, columns, sheets moved) advances the engine's transformation version, which drops them all.

type Search = (this: SearchOwner, key: unknown, range: SearchedRange, coordinate: unknown, options: SearchOptions) => number
type Find = (this: unknown, key: unknown, values: readonly unknown[], ifNoMatch?: string, occurrence?: string) => number

interface SearchPrototype {
	basicFind: Search
	findNormalizedValue: Find
}

interface Address {
	readonly sheet: number
	readonly row: number
	readonly col: number
}

// AbsoluteCellRange as read here: a whole column or row ends at Infinity.
interface CellRange extends SearchRange {
	readonly start: Address
	readonly end: Address
}

interface SearchedRange {
	readonly range?: CellRange
}

interface SearchOptions {
	readonly ordering?: string
	readonly ifNoMatch?: string
	readonly returnOccurrence?: string
}

type Graph = SearchGraph & {
	readonly lazilyTransformingAstService: { version(): number }
	getSheetHeight(sheet: number): number
	getSheetWidth(sheet: number): number
}

interface SearchOwner {
	readonly dependencyGraph: Graph
}

interface ContentChange {
	readonly address: Address
	readonly value?: unknown
	readonly oldValue?: unknown
}

// ColumnBinarySearch's hooks for the values the engine sets (no-ops of its own).
interface ColumnHooks {
	add(this: SearchOwner, value: unknown, address: Address): void
	remove(this: SearchOwner, value: unknown, address: Address): void
	change(this: SearchOwner, previous: unknown, next: unknown, address: Address): void
	applyChanges(this: SearchOwner, changes: Iterable<ContentChange>): void
	addColumns(this: SearchOwner, ...rest: unknown[]): void
	removeColumns(this: SearchOwner, ...rest: unknown[]): void
	removeSheet(this: SearchOwner, ...rest: unknown[]): void
	moveValues(this: SearchOwner, ...rest: unknown[]): void
	removeValues(this: SearchOwner, ...rest: unknown[]): void
	forceApplyPostponedTransformations(this: SearchOwner, ...rest: unknown[]): void
}

// A range searched: its index by occurrence, null until it is searched again (a range searched once, as a growing
// A$1:A1 is, is not worth one).
interface Indexed {
	readonly sheet: number
	readonly top: number
	readonly left: number
	readonly bottom: number
	readonly right: number
	first: Map<unknown, number> | null
	last: Map<unknown, number> | null
}

interface Searches {
	version: number
	// By range, least recently searched first.
	readonly ranges: Map<string, Indexed>
}

// Ranges shorter than this are read faster than an index is kept. A whole column or row qualifies whatever it holds:
// its index is built from its stored cells alone, no more than one search of it reads.
const MIN_INDEXED = 32

// The ranges remembered per engine: enough for a workbook's lookup tables, few enough that a value set checks them all
// cheaply (an engine with none indexed pays one map lookup per value).
const MAX_RANGES = 32

// By engine (its dependency graph), from the first value it reports: an engine that reports none (its column search
// is not ColumnBinarySearch) is never indexed.
const engines = new WeakMap<Graph, Searches>()

// The key of the exact search running now, as its caller gave it.
let searched: { readonly key: unknown } | null = null

let installed = false

// A value as the exact search compares it (text by its lower case), or undefined for one no key equals (empty cells,
// errors).
function compared(value: unknown): unknown {
	const raw = rawValue(value)

	if (typeof raw === "string") return raw.toLowerCase()

	return typeof raw === "number" || typeof raw === "boolean" ? raw : undefined
}

function searchesOf(graph: Graph): Searches {
	let searches = engines.get(graph)

	if (searches === undefined) {
		searches = { version: graph.lazilyTransformingAstService.version(), ranges: new Map() }
		engines.set(graph, searches)
	}

	return searches
}

// Drops the ranges a value set at `address` lands in (an array's whole block, from its corner): `value` and, for a
// change, the value it replaces.
function changed(graph: Graph, address: Address, value: unknown, replaced?: unknown): void {
	let height = 1
	let width = 1

	if (value instanceof SimpleRangeValue) {
		height = value.height()
		width = value.width()
	}

	if (replaced instanceof SimpleRangeValue) {
		height = Math.max(height, replaced.height())
		width = Math.max(width, replaced.width())
	}

	const bottom = address.row + height - 1
	const right = address.col + width - 1

	criteriaValuesSet(graph, address.sheet, address.row, address.col, bottom, right)
	valuesSet(address.sheet, address.row, address.col, bottom, right)

	const searches = engines.get(graph)

	if (searches === undefined) {
		searchesOf(graph)

		return
	}

	const ranges = searches.ranges

	for (const [name, range] of ranges) {
		if (
			range.sheet === address.sheet &&
			range.top <= bottom &&
			address.row <= range.bottom &&
			range.left <= right &&
			address.col <= range.right
		)
			ranges.delete(name)
	}
}

// A value set at `address` where the engine reports none (a cell calculated at a what-if value, table.ts, and set back):
// the indexes and criteria results over it are dropped, and running totals.
export function valueSet(graph: object, address: Address, value: unknown, replaced: unknown): void {
	newCalculation()
	changed(graph as Graph, address, value, replaced)
}

// Forgets every range indexed in an engine: its values changed where no change reports them (a circle iterating).
export function forgetExactSearches(graph: unknown): void {
	engines.get(graph as Graph)?.ranges.clear()
}

// Builds the index of a row or column: each compared value at its first (or last) position. A whole column (row) is
// read from its stored cells alone, or up to its end in force where it is mostly filled, as its search reads it.
function index(graph: Graph, range: CellRange, vertical: boolean, last: boolean): Map<unknown, number> | null {
	const sheet = range.start.sheet
	const whole = (vertical ? range.end.row : range.end.col) === Number.POSITIVE_INFINITY
	const found = new Map<unknown, number>()

	if (whole) {
		const stored = storedValues(graph, range)

		if (stored !== null) {
			// In the order the range reads them, so the first position kept is the first.
			for (let k = 0; k < stored.values.length; k++) {
				const value = compared(stored.values[k])
				const at = stored.at[k]

				if (value !== undefined && at !== undefined && (last || !found.has(value))) found.set(value, at)
			}

			return found
		}
	}

	let extent: number

	try {
		extent = whole
			? (vertical ? range.effectiveEndRow(graph) : range.effectiveEndColumn(graph)) + 1
			: vertical
				? graph.getSheetHeight(sheet)
				: graph.getSheetWidth(sheet)
	} catch {
		return null
	}

	const from = vertical ? range.start.row : range.start.col
	// Past the sheet's last row (column) every cell is empty, which no key equals.
	const to = Math.min(vertical ? range.end.row : range.end.col, extent - 1)

	for (let at = from; at <= to; at++) {
		const value = compared(
			graph.getScalarValue(vertical ? { sheet, row: at, col: range.start.col } : { sheet, row: range.start.row, col: at })
		)

		if (value !== undefined && (last || !found.has(value))) found.set(value, at - from)
	}

	return found
}

// An exact search answered from its range's index: the position, -1 when the key is not there, undefined where the
// range is not indexed (yet).
function indexedFind(owner: SearchOwner, key: unknown, searchedRange: SearchedRange, options: SearchOptions): number | undefined {
	const range = searchedRange.range

	if (range === undefined || options.ordering !== "none" || options.ifNoMatch !== "returnNotFound") return undefined

	const graph = owner.dependencyGraph
	const searches = engines.get(graph)
	const wanted = compared(key)

	if (searches === undefined || wanted === undefined || range.start.sheet !== range.end.sheet) return undefined

	const vertical = range.start.col === range.end.col

	if (!vertical && range.start.row !== range.end.row) return undefined

	const length = vertical ? range.end.row - range.start.row + 1 : range.end.col - range.start.col + 1

	if (length < MIN_INDEXED) return undefined

	const version = graph.lazilyTransformingAstService.version()

	if (version !== searches.version) {
		searches.ranges.clear()
		searches.version = version
	}

	const name = `${String(range.start.sheet)}:${String(range.start.row)}:${String(range.start.col)}:${String(range.end.row)}:${String(range.end.col)}`
	const ranges = searches.ranges
	const indexed = ranges.get(name)

	if (indexed === undefined) {
		if (ranges.size >= MAX_RANGES) {
			const oldest = ranges.keys().next()

			if (oldest.done !== true) ranges.delete(oldest.value)
		}

		ranges.set(name, {
			sheet: range.start.sheet,
			top: range.start.row,
			left: range.start.col,
			bottom: range.end.row,
			right: range.end.col,
			first: null,
			last: null
		})

		return undefined
	}

	ranges.delete(name)
	ranges.set(name, indexed)

	const last = (options.returnOccurrence ?? "first") !== "first"
	const found = last ? (indexed.last ??= index(graph, range, vertical, true)) : (indexed.first ??= index(graph, range, vertical, false))

	if (found === null) return undefined

	return found.get(wanted) ?? -1
}

// Hooks the column search's reports of the values the engine sets, so an index (and what criteriaCache.ts keeps) is
// dropped once its range changes.
function installChangeHooks(prototype: ColumnHooks): void {
	const { add, remove, change, applyChanges } = prototype

	prototype.add = function (value, address) {
		changed(this.dependencyGraph, address, value)
		add.call(this, value, address)
	}

	prototype.remove = function (value, address) {
		changed(this.dependencyGraph, address, value)
		remove.call(this, value, address)
	}

	prototype.change = function (previous, next, address) {
		changed(this.dependencyGraph, address, previous, next)
		change.call(this, previous, next, address)
	}

	prototype.applyChanges = function (changes) {
		for (const entry of changes) changed(this.dependencyGraph, entry.address, entry.value, entry.oldValue)

		applyChanges.call(this, changes)
	}

	// Cells moved, or columns or a sheet added or removed: every index goes.
	for (const name of [
		"addColumns",
		"removeColumns",
		"removeSheet",
		"moveValues",
		"removeValues",
		"forceApplyPostponedTransformations"
	] as const) {
		const hook = prototype[name]

		prototype[name] = function (...rest) {
			searchesOf(this.dependencyGraph).ranges.clear()
			forgetCriteria(this.dependencyGraph)
			hook.call(this, ...rest)
		}
	}
}

// Wraps the engine's search once, over what wholeRanges.ts installed before it.
export function installExactSearch(licenseKey: string): void {
	if (installed) return

	installed = true

	const probe = HyperFormula.buildEmpty({ licenseKey })

	try {
		const columnSearch = Object.getPrototypeOf(probe.columnSearch) as ColumnHooks
		const prototype = Object.getPrototypeOf(columnSearch) as SearchPrototype
		const basic = prototype.basicFind
		const normalized = prototype.findNormalizedValue

		installChangeHooks(columnSearch)

		prototype.basicFind = function (key, range, coordinate, options) {
			const indexed = indexedFind(this, key, range, options)

			if (indexed !== undefined) return indexed

			const outer = searched

			searched = { key }

			try {
				return basic.call(this, key, range, coordinate, options)
			} finally {
				searched = outer
			}
		}

		prototype.findNormalizedValue = function (key, values, ifNoMatch = "returnNotFound", occurrence = "first") {
			const given = searched === null ? undefined : rawValue(searched.key)

			if (ifNoMatch !== "returnNotFound" || given === undefined || (typeof given === "string" && typeof key !== "string"))
				return normalized.call(this, key, values, ifNoMatch, occurrence)

			const text = typeof given === "string" ? given.toLowerCase() : null
			const last = occurrence !== "first"
			const count = values.length

			for (let step = 0; step < count; step++) {
				const index = last ? count - 1 - step : step
				const value = rawValue(values[index])

				if (text === null ? value === given : typeof value === "string" && value.toLowerCase() === text) return index
			}

			return -1
		}
	} finally {
		probe.destroy()
	}
}
