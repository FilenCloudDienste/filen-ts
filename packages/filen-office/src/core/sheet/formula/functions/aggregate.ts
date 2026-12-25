import {
	CellError,
	EmptyValue,
	ErrorType,
	FunctionArgumentType,
	SimpleRangeValue,
	type ImplementedFunctions,
	type SimpleCellAddress
} from "hyperformula"
import { INDEX_REFERENCE_FUNCTION, INTERSECT_FUNCTION } from "../../functions/engineNames"
import {
	currentCalculation,
	divError,
	givesCell,
	naError,
	numError,
	rawNumber,
	ROW_FILTERED,
	ROW_HIDDEN,
	ROW_SHOWN,
	rowStateOf,
	SheetFunctionPlugin,
	unmodeledError,
	UNTOLD,
	unwrap,
	valueError,
	wholeTail,
	type PluginAst,
	type PluginCall,
	type PluginScalar,
	type PluginState,
	type PluginValue,
	type RawEvaluation
} from "./plugin"
import { areaReference, makesReference, referencesOf, type ReferenceArray } from "./indirect"
import { MAX_ARRAY_CELLS } from "../../refs/formulaRefs"
import { argumentValue, followNames } from "./lambda"
import { CHOOSING } from "./reference"
import { kth, mode, percentileExclusive, percentileInclusive, sampleVariance, populationVariance } from "./statistics"

// SUBTOTAL, AGGREGATE and COUNTBLANK as Excel calculates them. SUBTOTAL and AGGREGATE leave out the cells of their
// references that hold a SUBTOTAL or AGGREGATE themselves, so totals of totals are not counted twice
// (support.microsoft.com "SUBTOTAL function": "If there are other subtotals within ref1, ref2,… (or nested
// subtotals), these nested subtotals are ignored to avoid double counting"). Rows a filter hides are left out by
// every SUBTOTAL ("The SUBTOTAL function ignores any rows that are not included in the result of a filter, no matter
// which function_num value you use"), rows hidden by hand too by 101-111 (the same page), and both by AGGREGATE's
// options 1, 3, 5 and 7. The engine is told what is hidden (formulaEngine.ts); only rows count, not columns, as in
// Excel.

const NESTED = /\b(?:SUBTOTAL|AGGREGATE)\s*\(/i
// Whether a formula cell's formula holds one, by the engine's vertex of it.
const NESTED_VERTICES = new WeakMap<object, boolean>()

// The most running totals kept for one engine: a table of them has a column for each.
const MAX_RUNNING = 256

interface Cell {
	readonly value: PluginScalar
	// Where it is, for a value read from a reference.
	readonly address?: SimpleCellAddress
}

// What one aggregate counts, added up as its cells are read, in order.
interface Totals {
	count: number
	sum: number
	product: number
	// 0 for no number.
	largest: number
	smallest: number
	// Non-empty values, errors included (COUNTA).
	filled: number
	error: CellError | null
	// Every number, for the functions that need them all (LISTED, RANKED); null for the others.
	readonly numbers: number[] | null
}

// An argument as calculated: a value, a reference's cells with the reference, or an array of references (each read on its
// own); `address`: of the one cell the argument is.
interface Operand {
	readonly value: PluginValue | ReferenceArray
	readonly address?: SimpleCellAddress
}

// What a call leaves out of its references.
interface Skips {
	readonly nested: boolean
	readonly errors: boolean
	// The row state from which a row is left out (ROW_FILTERED: only filtered rows; ROW_HIDDEN: hidden ones too;
	// ROW_SHOWN: none).
	readonly rows: number
}

// The totals of one range from its first row to before `next`, which a range starting at the same cell and ending lower
// is read on from: a column of n SUBTOTAL(3,B$2:Bn) numbering the visible rows reads each row once, not n times.
interface Running {
	readonly totals: Totals
	next: number
}

// By engine (its dependency graph), those of one calculation, by range and what is left out, least recently read first.
const runnings = new WeakMap<object, { readonly calculation: number; readonly ranges: Map<string, Running> }>()

function runningOf(graph: object): Map<string, Running> {
	const calculation = currentCalculation()
	const known = runnings.get(graph)

	if (known?.calculation === calculation) return known.ranges

	const ranges = new Map<string, Running>()

	runnings.set(graph, { calculation, ranges })

	return ranges
}

function noTotals(keep: boolean): Totals {
	return { count: 0, sum: 0, product: 1, largest: 0, smallest: 0, filled: 0, error: null, numbers: keep ? [] : null }
}

function addNumber(totals: Totals, number: number): void {
	if (totals.count === 0 || number > totals.largest) totals.largest = number
	if (totals.count === 0 || number < totals.smallest) totals.smallest = number

	totals.count++
	totals.sum += number
	totals.product *= number
	totals.numbers?.push(number)
}

function deviation(variance: number | CellError): number | CellError {
	return variance instanceof CellError ? variance : Math.sqrt(variance)
}

function kArgument(k: PluginScalar): number | CellError {
	return k instanceof CellError ? k : (rawNumber(k) ?? valueError())
}

// The functions SUBTOTAL (1-11) and AGGREGATE (1-19) name, in three tables: of what is added up cell by cell,
const RUNNING: ReadonlyMap<number, (totals: Totals) => number | CellError> = new Map([
	[1, totals => (totals.count === 0 ? divError() : totals.sum / totals.count)],
	[2, totals => totals.count],
	[3, totals => totals.filled],
	[4, totals => totals.largest],
	[5, totals => totals.smallest],
	[6, totals => (totals.count === 0 ? 0 : totals.product)],
	[9, totals => totals.sum]
])

// of every number in order,
const LISTED: ReadonlyMap<number, (numbers: readonly number[]) => number | CellError> = new Map([
	[7, numbers => deviation(sampleVariance(numbers))],
	[8, numbers => deviation(populationVariance(numbers))],
	[10, sampleVariance],
	[11, populationVariance],
	[12, numbers => percentile(ascending(numbers), 0.5, 1, true)],
	[13, mode]
])

// and of the numbers sorted ascending and k.
const RANKED: ReadonlyMap<number, (sorted: readonly number[], k: number | CellError) => number | CellError> = new Map([
	[14, (sorted, k) => kth(sorted, k, true)],
	[15, (sorted, k) => kth(sorted, k, false)],
	[16, (sorted, k) => percentile(sorted, k, 1, true)],
	[17, (sorted, k) => percentile(sorted, k, 4, true)],
	[18, (sorted, k) => percentile(sorted, k, 1, false)],
	[19, (sorted, k) => percentile(sorted, k, 4, false)]
])

// The functions that count every value, errors among them, rather than raise the first error.
const COUNTING = new Set([2, 3])

// What an argument giving a reference is written as; anything else calculates values (INDEX over it a value too).
const REFERENCES: ReadonlySet<string> = new Set([
	"CELL_REFERENCE",
	"CELL_RANGE",
	"COLUMN_RANGE",
	"ROW_RANGE",
	"NAMED_EXPRESSION",
	"FUNCTION_CALL"
])

function ascending(numbers: readonly number[]): number[] {
	return [...numbers].sort((a, z) => a - z)
}

function percentile(sorted: readonly number[], k: number | CellError, per: 1 | 4, inclusive: boolean): number | CellError {
	if (k instanceof CellError) return k
	if (sorted.length === 0) return numError()

	if (per === 4) {
		const quart = Math.trunc(k)

		if (inclusive ? quart < 0 || quart > 4 : quart <= 0 || quart >= 4) return numError()

		return inclusive ? percentileInclusive(sorted, quart / 4) : percentileExclusive(sorted, quart / 4)
	}

	if (inclusive ? k < 0 || k > 1 : k <= 0 || k >= 1) return numError()

	return inclusive ? percentileInclusive(sorted, k) : percentileExclusive(sorted, k)
}

function isReferenceArray(value: PluginValue | ReferenceArray): value is ReferenceArray {
	return Array.isArray(value)
}

// The value an operand has at a row and column of the results: one row (column) of references the same along it.
function referenceAt(value: PluginValue | ReferenceArray, row: number, col: number): PluginValue {
	if (!isReferenceArray(value)) return value

	const line = value.length === 1 ? value[0] : value[row]

	return (line?.length === 1 ? line[0] : line?.[col]) ?? naError()
}

export class AggregateFunctions extends SheetFunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		SUBTOTAL: {
			method: "subtotal",
			parameters: [{ argumentType: FunctionArgumentType.NUMBER }, { argumentType: FunctionArgumentType.ANY }],
			repeatLastArgs: 1
		},
		AGGREGATE: {
			method: "aggregate",
			parameters: [
				{ argumentType: FunctionArgumentType.NUMBER },
				{ argumentType: FunctionArgumentType.NUMBER },
				{ argumentType: FunctionArgumentType.ANY }
			],
			repeatLastArgs: 1,
			enableArrayArithmeticForArguments: true
		},
		COUNTBLANK: {
			method: "countblank",
			parameters: [{ argumentType: FunctionArgumentType.RANGE }]
		}
	}

	// Whether a cell holds a SUBTOTAL or AGGREGATE.
	private nested(address: SimpleCellAddress | undefined): boolean {
		if (address === undefined) return false

		const vertex = this.dependencyGraph.getCell(address)

		// Values and empty cells hold no formula; a formula's answer is kept for its vertex (a new formula is a new one).
		if (vertex === undefined || !("getFormula" in vertex)) return false

		let known = NESTED_VERTICES.get(vertex)

		if (known === undefined) {
			const formula = this.formulaAt(address)

			known = formula !== undefined && NESTED.test(formula)
			NESTED_VERTICES.set(vertex, known)
		}

		return known
	}

	// What a reference argument gives, a one-cell reference kept as one (evaluateAst gives its value alone).
	private referred(node: PluginAst, state: PluginState): PluginValue {
		const interpreter = this.interpreter as unknown as RawEvaluation

		if (node.type === ("FUNCTION_CALL" as PluginAst["type"]) && "procedureName" in node && node.procedureName === "INDEX") {
			const [array] = node.args

			// INDEX's value form reads out a single cell's value: its reference form gives the cell, and an error for a
			// cell of an array.
			if (array !== undefined && REFERENCES.has(unwrap(array).type)) {
				const reference = interpreter.evaluateAstWithoutPostprocessing({ ...node, procedureName: INDEX_REFERENCE_FUNCTION }, state)

				if (reference instanceof SimpleRangeValue && reference.range !== undefined) return reference
			}
		}

		const value = interpreter.evaluateAstWithoutPostprocessing(node, state)

		if (value instanceof SimpleRangeValue && value.range !== undefined) return value

		const reference = this.followed(node, value, state)

		if (reference !== null) return reference
		if (value instanceof SimpleRangeValue) return value

		const number = rawNumber(value)

		return number === undefined || Number.isFinite(number) ? value : numError()
	}

	// The cells a defined name or a choosing function gave `value` from, as a reference, where the engine keeps the value
	// alone (one cell's, and all of XLOOKUP's); null for a value calculated and anything else.
	private followed(node: PluginAst, value: PluginValue, state: PluginState): SimpleRangeValue | null {
		const name = "procedureName" in node ? node.procedureName : undefined

		if (name === undefined ? node.type !== ("NAMED_EXPRESSION" as PluginAst["type"]) : !CHOOSING.has(name)) return null

		const [height, width] = value instanceof SimpleRangeValue ? [value.height(), value.width()] : [1, 1]

		// An array calculated, which following would calculate again.
		if (name !== "XLOOKUP" && (height > 1 || width > 1)) return null

		return areaReference(this.referenceArea(node, state), height, width, this.dependencyGraph)
	}

	private operand(ast: PluginAst, state: PluginState): Operand {
		const node = unwrap(ast)

		if (node.type === ("CELL_REFERENCE" as PluginAst["type"]) && "reference" in node)
			return { value: this.referred(node, state), address: node.reference.toSimpleCellAddress(state.formulaAddress) }

		if (node.type !== ("CELL_RANGE" as PluginAst["type"])) followNames(this, node, state.formulaAddress.sheet)

		return { value: makesReference(node) ? referencesOf(node, () => this.referred(node, state)) : this.referred(node, state) }
	}

	private *cells(value: PluginValue, address: SimpleCellAddress | undefined): Generator<Cell> {
		if (!(value instanceof SimpleRangeValue)) {
			yield address === undefined ? { value } : { value, address }

			return
		}

		if (value.range === undefined) {
			for (const row of value.data) for (const item of row) yield { value: item }

			return
		}

		for (const [item, at] of value.entriesFromTopLeftCorner(value.range.start)) yield { value: item, address: at }
	}

	// Adds a cell to `totals`, unless `skips` leaves it out.
	private add(totals: Totals, value: PluginScalar, address: SimpleCellAddress | undefined, skips: Skips): void {
		if (value === EmptyValue) return
		if (skips.rows !== ROW_SHOWN && address !== undefined && rowStateOf(address.sheet, address.row) >= skips.rows) return
		if (skips.nested && this.nested(address)) return

		if (value instanceof CellError) {
			// Neither left out nor counted: the whole result cannot be told.
			if (value === UNTOLD) unmodeledError()
			if (skips.errors) return

			totals.error ??= value
			totals.filled++

			return
		}

		totals.filled++

		const number = rawNumber(value)

		// A number typed as an argument counts; text and logical values in references do not.
		if (number !== undefined) addNumber(totals, number)
		else if (address === undefined && typeof value === "boolean") addNumber(totals, value ? 1 : 0)
	}

	// What `operands` give the function `type`; of an array of references the one at (`row`, `col`), #N/A past its end.
	private totals(type: number, operands: readonly Operand[], row: number, col: number, skips: Skips): Totals {
		const totals = noTotals(!RUNNING.has(type))

		for (const { value, address } of operands)
			for (const cell of this.cells(referenceAt(value, row, col), address)) this.add(totals, cell.value, cell.address, skips)

		return totals
	}

	// The totals of one block, read on from where this calculation last read a block starting at the same cell; null where
	// that was past this one's end, for any other argument and for a formula in no cell. Only an argument written as a
	// block: the engine calculates its every cell before the formula.
	private running(node: PluginAst, state: PluginState, skips: Skips): Totals | null {
		if (node.type !== ("CELL_RANGE" as PluginAst["type"]) || state.formulaVertex === undefined) return null

		// Its values are not gathered until read: only its place and size are.
		const block = this.referred(node, state)

		if (!(block instanceof SimpleRangeValue) || block.range === undefined) return null

		const { sheet, row: top, col: left } = block.range.start
		const right = left + block.width()
		const bottom = top + block.height()
		const ranges = runningOf(this.dependencyGraph)
		const key = `${String(sheet)}:${String(top)}:${String(left)}:${String(right)}:${String(skips.nested)}:${String(skips.errors)}:${String(skips.rows)}`
		const known = ranges.get(key)

		if (known !== undefined && known.next > bottom) return null

		const running = known ?? { totals: noTotals(false), next: top }

		// Not kept should a read fail part-way.
		ranges.delete(key)

		for (let row = running.next; row < bottom; row++) {
			for (let col = left; col < right; col++) {
				const address = { sheet, row, col }

				this.add(running.totals, this.dependencyGraph.getScalarValue(address), address, skips)
			}
		}

		running.next = bottom

		if (ranges.size >= MAX_RUNNING) {
			const oldest = ranges.keys().next()

			if (oldest.done !== true) ranges.delete(oldest.value)
		}

		ranges.set(key, running)

		return running.totals
	}

	// What the function `type` gives for its totals.
	private resultOf(type: number, totals: Totals): number | CellError {
		if (totals.error !== null && !COUNTING.has(type)) return totals.error

		return RUNNING.get(type)?.(totals) ?? LISTED.get(type)?.(totals.numbers ?? []) ?? valueError()
	}

	// The function `type` of `refs`: an array of its results where one of them is an array of references
	// (SUBTOTAL(109,OFFSET(A2,ROW(A2:A9)-ROW(A2),0)), each row's own total).
	private calculate(type: number, refs: readonly PluginAst[], state: PluginState, skips: Skips): number | CellError | SimpleRangeValue {
		const [ref] = refs
		const running = RUNNING.has(type) && refs.length === 1 && ref !== undefined ? this.running(unwrap(ref), state, skips) : null

		if (running !== null) return this.resultOf(type, running)

		const operands = refs.map(each => this.operand(each, state))
		const arrays = operands.flatMap(({ value }) => (isReferenceArray(value) ? [value] : []))
		const at = (row: number, col: number) => this.resultOf(type, this.totals(type, operands, row, col, skips))

		if (arrays.length === 0) return at(0, 0)

		const rows = Math.max(...arrays.map(array => array.length))
		const cols = Math.max(...arrays.map(array => array[0]?.length ?? 0))

		if (rows * cols > MAX_ARRAY_CELLS) return unmodeledError()

		return SimpleRangeValue.onlyValues(Array.from({ length: rows }, (_, row) => Array.from({ length: cols }, (_, col) => at(row, col))))
	}

	// The functions of an array and k: a value for each k of an array of them, in its shape. A cell holding the call
	// alone takes one k: the first of an array, the one in its row or column of a range.
	private ranked(call: PluginCall, type: number, array: PluginAst, k: PluginAst, state: PluginState, skips: Skips): PluginValue {
		const operand = this.operand(array, state)

		if (isReferenceArray(operand.value)) return unmodeledError()

		const totals = this.totals(type, [operand], 0, 0, skips)
		const sorted = totals.error === null ? ascending(totals.numbers ?? []) : []
		const at = (value: PluginScalar): number | CellError => totals.error ?? RANKED.get(type)?.(sorted, kArgument(value)) ?? valueError()
		const one = givesCell(call, state)
		const ks = this.evaluateAst(
			one ? ({ type: "FUNCTION_CALL", procedureName: INTERSECT_FUNCTION, args: [k] } as unknown as PluginAst) : k,
			state
		)

		return ks instanceof SimpleRangeValue ? SimpleRangeValue.onlyValues(ks.data.map(row => row.map(at))) : at(ks)
	}

	subtotal(ast: PluginCall, state: PluginState): unknown {
		const [first, ...refs] = ast.args

		if (first === undefined || refs.length === 0) return naError()

		const type = this.numberOf(this.scalar(first, state))

		if (type instanceof CellError) return type

		const index = Math.trunc(type)
		const base = index > 100 ? index - 100 : index

		if (base < 1 || base > 11) return valueError()

		return this.calculate(base, refs, state, { nested: true, errors: false, rows: index > 100 ? ROW_HIDDEN : ROW_FILTERED })
	}

	// AGGREGATE(function_num, options, ref1, [ref2], ...) or, for 14-19, (function_num, options, array, k)
	// (support.microsoft.com "AGGREGATE function"). Options 0-3 leave out nested totals, 2, 3, 6 and 7 errors.
	aggregate(ast: PluginCall, state: PluginState): unknown {
		const [first, second, ...refs] = ast.args

		if (first === undefined || second === undefined || refs.length === 0) return valueError()

		const type = this.numberOf(this.scalar(first, state))
		const options = this.numberOf(this.scalar(second, state))

		if (type instanceof CellError) return type
		if (options instanceof CellError) return options

		const index = Math.trunc(type)
		const option = Math.trunc(options)

		if (index < 1 || index > 19 || option < 0 || option > 7) return valueError()

		const skips: Skips = {
			nested: option <= 3,
			errors: option === 2 || option === 3 || option === 6 || option === 7,
			rows: option % 2 === 1 ? ROW_HIDDEN : ROW_SHOWN
		}

		if (index >= 14) {
			const [array, k, ...rest] = refs

			if (array === undefined || k === undefined || rest.length > 0) return valueError()

			return this.ranked(ast, index, array, k, state, skips)
		}

		const result = this.calculate(index, refs, state, skips)

		// Its arguments are read as arrays in an ordinary formula too, whose cell takes the first of the results.
		return result instanceof SimpleRangeValue && givesCell(ast, state) ? (result.data[0]?.[0] ?? EmptyValue) : result
	}

	// COUNTBLANK(range): empty cells, and cells whose formula gives "" (support.microsoft.com "COUNTBLANK function").
	countblank(ast: PluginCall, state: PluginState): unknown {
		const [range, ...rest] = ast.args

		if (range === undefined || rest.length > 0) return naError()

		const value = argumentValue(this.interpreter, unwrap(range), state)

		if (!(value instanceof SimpleRangeValue)) return value === EmptyValue || value === "" ? 1 : 0

		let count = 0

		for (const item of value.valuesFromTopLeftCorner()) if (item === EmptyValue || item === "") count++

		return count + wholeTail(value)
	}

	private scalar(ast: PluginAst, state: PluginState): PluginScalar {
		const value = this.evaluateAst(ast, state)

		if (!(value instanceof SimpleRangeValue)) return value

		return value.width() === 1 && value.height() === 1 ? (value.data[0]?.[0] ?? EmptyValue) : new CellError(ErrorType.VALUE)
	}
}
