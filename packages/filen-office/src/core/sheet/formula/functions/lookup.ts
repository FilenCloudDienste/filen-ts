import { EmptyValue, FunctionArgumentType, HyperFormula, SimpleRangeValue, type ImplementedFunctions } from "hyperformula"
import { lastLineValue, uniformTail, type Plugin } from "./blankTails"
import {
	ARRAY_ARGUMENTS,
	isArrayOfArrays,
	naError,
	refError,
	SheetFunctionPlugin,
	unmodeledError,
	unwrap,
	valueError,
	type PluginAst,
	type PluginCall,
	type PluginScalar,
	type PluginState,
	type PluginValue
} from "./plugin"
import { approximate, lookupEquals, lookupValue, nearestIndex, sameClass, sortedIndex, wildcard, type Lookup, type Vector } from "./values"
import { filledEnd } from "../wholeRanges"

// LOOKUP and XMATCH as support.microsoft.com defines them. Their arrays are evaluated as arrays
// (LOOKUP(2,1/(A1:A9="x"),B1:B9) in an ordinary formula), as Excel does.

type Graph = HyperFormula["dependencyGraph"]

// One row (`across`) or column of a range or array.
function lineOf(where: SimpleRangeValue, graph: Graph, across: boolean, line: number): Vector {
	const length = across ? where.width() : where.height()
	const range = where.range
	const held = (index: number): PluginScalar => (across ? where.data[line]?.[index] : where.data[index]?.[line]) ?? EmptyValue

	if (range === undefined) return { length, at: held, filled: () => length }

	const { sheet, start } = range
	const fixed = (across ? start.row : start.col) + line
	const first = across ? start.col : start.row

	return {
		length,
		at: index => {
			const value: unknown = graph.getCellValue(
				across ? { sheet, row: fixed, col: first + index } : { sheet, row: first + index, col: fixed }
			)

			// A cell holding an array reads as the range's data gives it.
			return value instanceof SimpleRangeValue ? held(index) : (value as PluginScalar)
		},
		filled: () => filledEnd(graph, sheet, fixed, across) - first
	}
}

// The values of a one-row or one-column argument, or null for a block.
function vectorIn(where: SimpleRangeValue, graph: Graph): Vector | null {
	const width = where.width()
	const height = where.height()

	return width !== 1 && height !== 1 ? null : lineOf(where, graph, height === 1, 0)
}

// The empty rows of a whole column past where the engine ends reading it, each as `value`.
interface Tail {
	readonly value: PluginScalar
	readonly count: number
}

// A vector and its tail where a key of the key's class may meet it: a position at the vector's length or past it is the
// tail's.
function withTail(vector: Vector, tail: Tail | undefined, key: Lookup): Vector {
	const value = tail === undefined ? null : lookupValue(tail.value)

	if (tail === undefined || value === null || !sameClass(value, key)) return vector

	const length = vector.length + tail.count

	return { length, at: index => (index < vector.length ? vector.at(index) : tail.value), filled: () => length }
}

// The position of the value equal to `key` (text without regard to case, with wildcards when asked), the first or
// the last; -1 when none.
function exactIndex(values: Vector, key: Lookup, wildcards: boolean, fromEnd: boolean): number {
	const pattern = wildcards && typeof key === "string" ? wildcard(key) : null
	const matches = pattern === null ? lookupEquals(key) : (value: Lookup): boolean => typeof value === "string" && pattern(value)
	const count = values.length

	for (let step = 0; step < count; step++) {
		const index = fromEnd ? count - 1 - step : step
		const value = lookupValue(values.at(index))

		if (value !== null && matches(value)) return index
	}

	return -1
}

type MatchRange = { width(): number; height(): number }
type MatchSearch = { advancedFind(matcher: (value: unknown) => boolean, range: MatchRange, options: object): number }
type DoMatch = (this: { columnSearch: MatchSearch; rowSearch: MatchSearch }, key: unknown, range: MatchRange, type: number) => unknown

const FIRST = { returnOccurrence: "first" } as const
// * any run, ? one character, ~ escaping the next.
const WILDCARD = /[*?~]/

let wildcardMatch = false

// The engine's MATCH with match_type 0 and a text key holding * ? or ~ searched with Excel's wildcards
// (support.microsoft.com MATCH; the engine's own wildcard path reads ? as at most one character). The search is the
// engine's advancedFind, so a whole column reads only its stored cells (wholeRanges.ts); match_type 1 and -1, other
// keys and the argument checks stay the engine's own. Once.
export function installWildcardMatch(): void {
	if (wildcardMatch) return

	wildcardMatch = true

	const prototype = HyperFormula.getFunctionPlugin("MATCH")?.prototype as { doMatch?: DoMatch } | undefined
	const doMatch = prototype?.doMatch

	if (prototype === undefined || doMatch === undefined) return

	prototype.doMatch = function (key, range, type) {
		if (type !== 0 || typeof key !== "string" || !WILDCARD.test(key) || (range.width() > 1 && range.height() > 1))
			return doMatch.call(this, key, range, type)

		const test = wildcard(key)
		const search = range.width() === 1 ? this.columnSearch : this.rowSearch
		const index = search.advancedFind(value => typeof value === "string" && test(value), range, FIRST)

		return index < 0 ? naError() : index + 1
	}
}

type TableSearch = { readonly ordering: "asc" | "none"; readonly ifNoMatch: "returnLowerBound" | "returnNotFound" }
type DoLookup = (key: PluginScalar, table: SimpleRangeValue, index: number, search: TableSearch) => unknown

interface TableLookupHost {
	runFunction(args: PluginAst[], state: PluginState, metadata: unknown, run: (...args: never[]) => unknown): unknown
	metadata(name: string): unknown
	doVlookup: DoLookup
	doHlookup: DoLookup
}

type TableLookup = (this: TableLookupHost, ast: PluginCall, state: PluginState) => unknown

const SORTED: TableSearch = { ordering: "asc", ifNoMatch: "returnLowerBound" }
const UNSORTED: TableSearch = { ordering: "none", ifNoMatch: "returnNotFound" }

// A table_array written as one of these is a reference or an array already, read as it is.
const AS_WRITTEN: ReadonlySet<string> = new Set([
	"CELL_REFERENCE",
	"CELL_RANGE",
	"COLUMN_RANGE",
	"ROW_RANGE",
	"NAMED_EXPRESSION",
	"ARRAY",
	"ERROR"
])

// A call's arguments with its table_array (the second) calculated as an array, by the call's arguments.
const arrayTables = new WeakMap<readonly PluginAst[], PluginAst[]>()

// The arguments of a lookup whose table_array is calculated (CHOOSE({1,2},B:B,A:A), A1:A9&B1:B9) with that calculated
// as an array, as Excel reads an argument that takes one (the engine would read it at the formula's row in an ordinary
// formula, so CHOOSE gave one column): the table wrapped in ARRAYFORMULA, whose value a range passes through as it is.
function tableArguments(args: PluginAst[], state: PluginState): PluginAst[] {
	const table = args[1]

	if (table === undefined || state.arraysFlag || AS_WRITTEN.has(unwrap(table).type)) return args

	let wrapped = arrayTables.get(args)

	if (wrapped === undefined) {
		const call = { type: "FUNCTION_CALL", procedureName: "ARRAYFORMULA", args: [table] } as unknown as PluginAst

		wrapped = [...args]
		wrapped[1] = call
		arrayTables.set(args, wrapped)
	}

	return wrapped
}

// A lookup_value as a lookup searches it: a blank cell is 0.
function blankAsZero(value: PluginScalar): PluginScalar {
	return value === EmptyValue ? 0 : value
}

function searchedValue(value: PluginScalar): Lookup | null {
	return lookupValue(blankAsZero(value))
}

// VLOOKUP or HLOOKUP over any table_array: a range, an array constant or a computed array (CHOOSE({1,2},B:B,A:A),
// FILTER, SORT, VSTACK), as Excel and LibreOffice take it (support.microsoft.com "VLOOKUP function"). The engine's own
// gave #VALUE! for anything but a range, though its search reads an array as well; a range still searches as the
// engine's own did (its column index, the whole-column reads of wholeRanges.ts).
function tableLookup(name: "VLOOKUP" | "HLOOKUP"): TableLookup {
	const across = name === "HLOOKUP"

	return function (ast, state) {
		return this.runFunction(
			tableArguments(ast.args, state),
			state,
			this.metadata(name),
			(key: PluginScalar, table: SimpleRangeValue, index: number, sorted: boolean) => {
				const range = table.range
				const size = across ? (range ?? table).height() : (range ?? table).width()

				if (index < 1) return valueError()
				if (index > size) return refError()

				const search = sorted ? SORTED : UNSORTED
				const value = blankAsZero(key)

				return across ? this.doHlookup(value, table, index - 1, search) : this.doVlookup(value, table, index - 1, search)
			}
		)
	}
}

let tableLookups = false

// The engine's VLOOKUP and HLOOKUP over arrays as well as ranges (tableLookup), and its XLOOKUP of an array of values
// (liftedXlookup). Once.
export function installTableLookups(): void {
	if (tableLookups) return

	tableLookups = true

	for (const name of ["VLOOKUP", "HLOOKUP"] as const) {
		const plugin = HyperFormula.getFunctionPlugin(name)
		const method = plugin?.implementedFunctions[name]?.method

		if (plugin === undefined || method === undefined) continue

		;(plugin.prototype as unknown as Record<string, TableLookup>)[method] = tableLookup(name)
	}

	const plugin = HyperFormula.getFunctionPlugin("XLOOKUP")
	const method = plugin?.implementedFunctions["XLOOKUP"]?.method
	const prototype = plugin?.prototype as unknown as Record<string, LiftedMethod> | undefined
	const run = method === undefined ? undefined : prototype?.[method]

	if (method !== undefined && prototype !== undefined && run !== undefined) prototype[method] = liftedXlookup(run)
}

interface ArgumentsHost {
	evaluateAst(ast: PluginAst, state: PluginState): PluginValue
}

type LiftedMethod = (this: ArgumentsHost, ast: PluginCall, state: PluginState) => unknown

// XLOOKUP over an array of lookup values (or modes): the engine gives one line of return_array for each, which it fails
// to put into one array. Excel gives the first value of each line.
function liftedXlookup(run: LiftedMethod): LiftedMethod {
	return function (ast, state) {
		try {
			return run.call(this, ast, state)
		} catch (error) {
			if (!isArrayOfArrays(error)) throw error
		}

		const values = ast.args.map(arg => this.evaluateAst(arg, state))
		// lookup_array and return_array are read whole.
		const lifted = values.map((value, index) => (index !== 1 && index !== 2 && value instanceof SimpleRangeValue ? value.data : null))
		const height = Math.max(...lifted.map(rows => rows?.length ?? 1))
		const width = Math.max(...lifted.map(rows => rows?.[0]?.length ?? 1))
		const own = Object.getOwnPropertyDescriptor(this, "evaluateAst")
		const evaluate = this.evaluateAst
		let row = 0
		let col = 0

		this.evaluateAst = (node, at) => {
			const index = ast.args.indexOf(node)
			const rows = lifted[index]

			if (index < 0) return evaluate.call(this, node, at)
			if (rows === null || rows === undefined) return values[index] as PluginValue

			return rows[rows.length === 1 ? 0 : row]?.[rows[0]?.length === 1 ? 0 : col] ?? naError()
		}

		try {
			const found: PluginScalar[][] = []

			for (row = 0; row < height; row++) {
				const line: PluginScalar[] = []

				for (col = 0; col < width; col++) {
					const value = run.call(this, ast, state)

					line.push(value instanceof SimpleRangeValue ? (value.data[0]?.[0] ?? EmptyValue) : (value as PluginScalar))
				}

				found.push(line)
			}

			return SimpleRangeValue.onlyValues(found)
		} finally {
			if (own === undefined) Reflect.deleteProperty(this, "evaluateAst")
			else Object.defineProperty(this, "evaluateAst", own)
		}
	}
}

export class LookupFunctions extends SheetFunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		LOOKUP: {
			method: "lookup",
			parameters: [
				{ argumentType: FunctionArgumentType.NOERROR },
				{ argumentType: FunctionArgumentType.RANGE },
				{ argumentType: FunctionArgumentType.RANGE, optionalArg: true, emptyAsDefault: true }
			],
			...ARRAY_ARGUMENTS
		},
		XMATCH: {
			method: "xmatch",
			parameters: [
				{ argumentType: FunctionArgumentType.NOERROR },
				{ argumentType: FunctionArgumentType.RANGE },
				{ argumentType: FunctionArgumentType.INTEGER, defaultValue: 0, emptyAsDefault: true },
				{ argumentType: FunctionArgumentType.INTEGER, defaultValue: 1, emptyAsDefault: true }
			],
			...ARRAY_ARGUMENTS
		}
	}

	// LOOKUP(lookup_value, lookup_vector, [result_vector]) and LOOKUP(lookup_value, array): the largest value at most
	// lookup_value, found as in a sorted vector. The array form searches the first row of an array wider than tall
	// (else its first column) and gives the last row's (column's) value there. (A result_vector of one cell is read
	// from that cell along lookup_vector: refs/formulaRefs.ts gives the engine the cells.)
	lookup(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(
			ast.args,
			state,
			this.metadata("LOOKUP"),
			(value: PluginScalar, where: SimpleRangeValue, result?: SimpleRangeValue) => {
				const key = searchedValue(value)

				if (key === null) return naError()

				const graph = this.dependencyGraph
				const width = where.width()
				const height = where.height()
				// A block as lookup_vector (LibreOffice's reading; Excel's page wants one row or column), as the array form's:
				// its first row when wider than tall, else its first column.
				const byRow = width > height
				const searched = lineOf(where, graph, byRow, 0)

				if (result === undefined && width > 1 && height > 1) {
					const found = approximate(searched, key, false)

					return found < 0 ? naError() : lineOf(where, graph, byRow, (byRow ? height : width) - 1).at(found)
				}

				// A whole column's empty rows past where the engine ends reading it: as many more of its last value (the
				// first empty row's), Excel's search ending in the grid's last row (LOOKUP(2,1/(A:A=""),ROW(A:A))).
				const tail = this.tailOf(ast, 1, state, searched)

				if (tail === null) return unmodeledError()

				const found = approximate(withTail(searched, tail, key), key, false)

				if (found < 0) return naError()

				if (found >= searched.length) {
					if (result === undefined) return tail?.value ?? naError()

					const value = lastLineValue(this as unknown as Plugin, ast.args[2], state)

					if (value instanceof SimpleRangeValue) return value.data[0]?.[0] ?? naError()

					return value === undefined || value === null ? unmodeledError() : (value as PluginScalar)
				}

				if (result === undefined) return searched.at(found)

				const results = vectorIn(result, graph)

				return results !== null && found < results.length ? results.at(found) : naError()
			}
		)
	}

	// XMATCH(lookup_value, lookup_array, [match_mode], [search_mode]): the position of a match in a row or column.
	// match_mode 0 exact, -1 exact or the next smaller, 1 exact or the next larger, 2 wildcards; search_mode 1 from the
	// first, -1 from the last, 2 and -2 binary over an ascending or descending array.
	xmatch(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(
			ast.args,
			state,
			this.metadata("XMATCH"),
			(value: PluginScalar, where: SimpleRangeValue, matchMode: number, searchMode: number) => {
				const key = searchedValue(value)
				const values = vectorIn(where, this.dependencyGraph)

				if (values === null) return valueError()
				if (![0, -1, 1, 2].includes(matchMode) || ![1, -1, 2, -2].includes(searchMode)) return valueError()
				if (key === null) return naError()

				let found: number

				const tail = this.tailOf(ast, 1, state, values)

				if (tail === null) return unmodeledError()

				if (searchMode === 2 || searchMode === -2) {
					const mode = matchMode === -1 || matchMode === 1 ? matchMode : 0

					found = sortedIndex(withTail(values, tail, key), key, searchMode === -2, mode)
				} else if (matchMode === -1 || matchMode === 1) found = nearestIndex(values, key, matchMode, searchMode === -1)
				else found = exactIndex(values, key, matchMode === 2, searchMode === -1)

				// From the last, a match in the first empty row is one in the grid's last row.
				if (tail !== undefined && searchMode === -1 && found === values.length - 1) found += tail.count

				return found < 0 ? naError() : found + 1
			}
		)
	}

	// The empty rows of the whole columns argument `index` reads past where the engine ends reading them, each as the
	// vector's last value (its first empty row's); undefined when it reads none, null when they are not read the same.
	private tailOf(ast: PluginCall, index: number, state: PluginState, values: Vector): Tail | undefined | null {
		const count = uniformTail(this as unknown as Plugin, ast.args[index], state)

		if (count === null) return null

		return count === 0 || values.length === 0 ? undefined : { value: values.at(values.length - 1), count }
	}
}
