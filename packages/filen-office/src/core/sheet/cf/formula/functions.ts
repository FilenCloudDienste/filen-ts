import { dateSerial, serialDate, type DateParts } from "../../numfmt/date"
import { formatValue, numFmt } from "../../numfmt/format"
import { SectionKind, Tok } from "../../numfmt/parse"
import { SHEET_MAX_CELL_TEXT, SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetId } from "../../protocol"
import { wildcardMatcher, type WildcardMatcher } from "../../find/match"
import { columnName } from "../../refs/cellRef"
import { textOrder } from "../../sort/order"
import type { FormulaHost, FormulaPosition } from "./evaluate"
import { parseFormula, type FormulaNode } from "./syntax"
import {
	DerivedArray,
	FormulaError,
	MAX_ARRAY_CELLS,
	Unsupported,
	arrayAt,
	compareValues,
	denseValues,
	equalValues,
	isArray,
	isRef,
	refCols,
	refRows,
	storedCols,
	storedRows,
	tailCells,
	toBoolean,
	type FormulaArray,
	type FormulaRef,
	type FormulaValue,
	type Scalar
} from "./values"

// x^y as Excel calculates it, for POWER and the ^ operator: 0^0 is #NUM!, 0 to a negative power #DIV/0!, a result past
// a double (or none, a negative number to a fraction) #NUM!.
export function power(x: number, y: number): number | FormulaError {
	if (x === 0 && y <= 0) return y === 0 ? FormulaError.NUM : FormulaError.DIV0

	const result = x ** y

	return Number.isFinite(result) ? result : FormulaError.NUM
}

// The worksheet functions a rule's formula may call, as Excel's function reference (support.microsoft.com) defines
// them: the logical, information, text, math, lookup and date functions conditional formats and validations use.
// A function not listed here is not calculated (the rule is not applied).

export interface FunctionContext {
	readonly host: FormulaHost
	readonly position: FormulaPosition
	node(node: FormulaNode): FormulaValue
	scalar(value: FormulaValue): Scalar
	array(value: FormulaValue): FormulaArray
	// Within a pass (FormulaEvaluator.pass), what `build` makes of `owner` (refKey of a reference, an array) for `use`,
	// once a second cell asks for it; undefined otherwise (the caller works without it). `cells`: how many cells it holds,
	// for what grows with the range. `by`: who asks (a set of criteria): a second cell asking by the same does not count.
	kept<T>(owner: object | string, use: string, build: () => T, cells?: (value: T) => number, by?: string): T | undefined
	// Whether a function is calculated for each cell of an array now (mapAll's `lifts`).
	readonly lifting: boolean
	// Counts the cells walked for one result: Unsupported past what the cells of arrays may walk together for the cells of
	// one tile.
	walked(cells: number): void
	// A value as the number arithmetic takes it for, text read in the workbook's locale.
	number(value: Scalar): number | FormulaError
	// Text as the number the criteria's equalities take it for, a cell's and a criterion's alike: a number as the file has
	// it, else as the workbook's locale reads it. Null for text that is none. A pass reads each text once.
	numberOf(text: string): number | null
	// A value as text, a number written so that `number` reads it back.
	text(value: Scalar): string | FormulaError
	map1(value: FormulaValue, apply: (value: Scalar) => Scalar): FormulaValue
	map2(left: FormulaValue, right: FormulaValue, apply: (a: Scalar, b: Scalar) => Scalar): FormulaValue
	// Any number of values combined as map2 combines two (`cells` is one array, filled anew for each cell). `lifts`: `apply`
	// calculates a function, which reads for all the cells what each of them reads once (FormulaEvaluator.lift).
	mapAll(values: readonly FormulaValue[], apply: (cells: readonly Scalar[]) => Scalar, lifts?: boolean): FormulaArray
}

export type SheetFunction = (context: FunctionContext, args: readonly FormulaNode[]) => FormulaValue

// A reference as a key of what a pass keeps of it.
export function refKey(ref: FormulaRef): string {
	return `${String(ref.sheet)}:${String(ref.startRow)}:${String(ref.startCol)}:${String(ref.endRow)}:${String(ref.endCol)}`
}

function arity(args: readonly FormulaNode[], min: number, max: number): void {
	if (args.length < min || args.length > max) throw new Unsupported("a function given the wrong number of arguments")
}

function arg(context: FunctionContext, args: readonly FormulaNode[], index: number): FormulaValue {
	const node = args[index]

	return node === undefined ? null : context.node(node)
}

function scalarArg(context: FunctionContext, args: readonly FormulaNode[], index: number): Scalar {
	return context.scalar(arg(context, args, index))
}

function numberArg(context: FunctionContext, args: readonly FormulaNode[], index: number, fallback?: number): number | FormulaError {
	if (fallback !== undefined && (args[index] === undefined || args[index]?.kind === "missing")) return fallback

	return context.number(scalarArg(context, args, index))
}

function textArg(context: FunctionContext, args: readonly FormulaNode[], index: number): string | FormulaError {
	return context.text(scalarArg(context, args, index))
}

// Whether a value is several cells.
function several(value: FormulaValue): value is FormulaRef | FormulaArray {
	return isRef(value) ? refRows(value) > 1 || refCols(value) > 1 : isArray(value) && (value.rows > 1 || value.cols > 1)
}

// Whether a node gives one value for every cell, told by its syntax: what most arguments are, asked before any is
// evaluated.
function single(node: FormulaNode): boolean {
	switch (node.kind) {
		case "value":
		case "missing":
			return true
		case "area": {
			const { ref } = node

			return (
				ref.startRow === ref.endRow &&
				ref.startCol === ref.endCol &&
				ref.startRowAbs === ref.endRowAbs &&
				ref.startColAbs === ref.endColAbs
			)
		}
		case "unary":
		case "percent":
			return single(node.operand)
		case "binary":
			return node.op !== ":" && single(node.left) && single(node.right)
		default:
			return false
	}
}

// Which of a function's arguments, by index.
type Which = (index: number) => boolean

const every: Which = () => true
const none: Which = () => false
const odd: Which = index => index % 2 === 1
const evenPastFirst: Which = index => index > 0 && index % 2 === 0
const at = (...indexes: readonly number[]): Which => {
	return index => indexes.includes(index)
}

// A function whose arguments at `singles` take one value: given several cells there, it is calculated for each, as array
// formulas do. Its arguments at `along`, which it applies itself to each cell of an array, then go cell by cell with
// them; the others (a range, a table) stay whole, read once for all the cells.
function lifted(singles: Which, fn: SheetFunction, along: Which = none): SheetFunction {
	return (context, args) => {
		let given: FormulaNode[] | null = null
		let many = false

		for (let index = 0; index < args.length; index++) {
			const node = args[index]

			if (node === undefined || !singles(index) || single(node)) continue

			const value = context.node(node)

			given ??= args.slice()
			given[index] = { kind: "given", value }
			many ||= several(value)
		}

		if (given === null) return fn(context, args)
		if (!many) return fn(context, given)

		const each: number[] = []
		const values: FormulaValue[] = []
		const nodes = given.map((node, index): FormulaNode => {
			if (node.kind === "missing") return node

			const value = context.node(node)

			if (singles(index) || along(index)) {
				each.push(index)
				values.push(value)
			}

			return { kind: "given", value }
		})

		return context.mapAll(
			values,
			cells => {
				each.forEach((index, k) => {
					nodes[index] = { kind: "value", value: cells[k] ?? null }
				})

				return context.scalar(fn(context, nodes))
			},
			true
		)
	}
}

// IF for one condition: the branch it chooses alone is evaluated, and stays a reference when it is one. For several, each
// cell's from both.
function choose(context: FunctionContext, condition: FormulaValue, yes: () => FormulaValue, no: () => FormulaValue): FormulaValue {
	if (!several(condition)) {
		const truth = toBoolean(context.scalar(condition))

		return truth instanceof FormulaError ? truth : truth ? yes() : no()
	}

	return context.mapAll([condition, yes(), no()], ([value = null, chosen = null, other = null]) => {
		const truth = toBoolean(value)

		return truth instanceof FormulaError ? truth : ((truth ? chosen : other) ?? 0)
	})
}

// IFS from its condition at `index` on.
function firstTrue(context: FunctionContext, args: readonly FormulaNode[], index: number): FormulaValue {
	if (index >= args.length) return FormulaError.NA

	return choose(
		context,
		arg(context, args, index),
		() => arg(context, args, index + 1),
		() => firstTrue(context, args, index + 2)
	)
}

// ROW and COLUMN: of several rows (columns), the number of each. Of more than an array holds only the first is given.
function numbered(first: number, count: number, rows: boolean): FormulaValue {
	if (count === 1) return first
	if (count > MAX_ARRAY_CELLS)
		return new DerivedArray(
			rows ? { rows: count, cols: 1 } : { rows: 1, cols: count },
			() => first,
			() => {
				throw new Unsupported("the numbers of a whole column's rows")
			}
		)

	const values = Array.from({ length: count }, (_, k) => first + k)

	return rows ? { kind: "array", rows: count, cols: 1, values } : { kind: "array", rows: 1, cols: count, values }
}

// A function of one value applied to each value of an array argument.
function unaryFn(apply: (value: Scalar, context: FunctionContext) => Scalar): SheetFunction {
	return (context, args) => {
		arity(args, 1, 1)

		return context.map1(arg(context, args, 0), value => apply(value, context))
	}
}

function numberFn(apply: (value: number) => Scalar): SheetFunction {
	return (context, args) => {
		arity(args, 1, 1)

		return context.map1(arg(context, args, 0), value => {
			const number = context.number(value)

			return number instanceof FormulaError ? number : apply(number)
		})
	}
}

// --- Aggregates ---

// What the aggregates need of a reference's cells, kept for a pass: the sum, count, least and greatest of its numbers,
// how many cells hold anything, and the first error.
interface Totals {
	sum: number
	count: number
	min: number
	max: number
	filled: number
	error: FormulaError | null
}

function noTotals(): Totals {
	return { sum: 0, count: 0, min: Number.POSITIVE_INFINITY, max: Number.NEGATIVE_INFINITY, filled: 0, error: null }
}

function addNumber(totals: Totals, value: number, times: number): void {
	totals.sum += value * times
	totals.count += times

	if (value < totals.min) totals.min = value
	if (value > totals.max) totals.max = value
}

// The most cells of a reference read anew each time: keeping what so few hold costs more than reading them.
const FEW_CELLS = 8

function isSmall(ref: FormulaRef): boolean {
	return refRows(ref) * refCols(ref) <= FEW_CELLS
}

function keptTotals(context: FunctionContext, ref: FormulaRef): Totals | undefined {
	if (isSmall(ref)) return undefined

	return context.kept(refKey(ref), "totals", () => {
		const totals = noTotals()

		context.host.forEach(ref, (_row, _col, cell) => {
			if (cell !== null) totals.filled++
			if (typeof cell === "number") addNumber(totals, cell, 1)
			else if (cell instanceof FormulaError) totals.error ??= cell
		})

		return totals
	})
}

// The numbers of the arguments as Excel's SUM family reads them: in a reference or array only numbers count;
// given directly, logicals and numeric text count too. The first error stops it. A number an array holds past what it
// stores is given once, with how often it is there. `take`: a reference's kept totals taken in place of its numbers, or
// refused (false).
function numbers(
	context: FunctionContext,
	args: readonly FormulaNode[],
	visit: (value: number, times: number) => void,
	take?: (totals: Totals) => boolean
): FormulaError | null {
	for (const node of args) {
		if (node.kind === "missing") continue

		const value = context.node(node)

		if (isRef(value)) {
			const known = take === undefined ? undefined : keptTotals(context, value)

			if (known !== undefined) {
				if (known.error !== null) return known.error
				if (take?.(known) === true) continue
			}

			let error: FormulaError | null = null

			context.host.forEach(value, (_row, _col, cell) => {
				if (error !== null) return
				if (cell instanceof FormulaError) error = cell
				else if (typeof cell === "number") visit(cell, 1)
			})

			if (error !== null) return error
		} else if (isArray(value)) {
			for (const item of value.values) {
				if (item instanceof FormulaError) return item
				if (typeof item === "number") visit(item, 1)
			}

			const fill = value.fill ?? null
			const tail = tailCells(value)

			if (tail > 0 && fill instanceof FormulaError) return fill
			if (tail > 0 && typeof fill === "number") visit(fill, tail)
		} else {
			const number = context.number(value)

			if (number instanceof FormulaError) return number

			visit(number, 1)
		}
	}

	return null
}

// The totals of the arguments' numbers. `sums`: their sum is asked for, which adds them up in their order: a range's
// kept sum is only the running one where nothing came before it.
function totalled(context: FunctionContext, args: readonly FormulaNode[], sums: boolean): Totals | FormulaError {
	const totals = noTotals()
	const error = numbers(
		context,
		args,
		(value, times) => {
			addNumber(totals, value, times)
		},
		known => {
			if (sums && totals.count > 0) return false

			totals.sum += known.sum
			totals.count += known.count
			totals.min = Math.min(totals.min, known.min)
			totals.max = Math.max(totals.max, known.max)

			return true
		}
	)

	return error ?? totals
}

// The arguments' numbers, least first; one reference's or array's kept for a pass (an array's let go with it, which its
// cells are not counted for). Not to be changed.
function ascending(context: FunctionContext, args: readonly FormulaNode[]): readonly number[] | FormulaError {
	const collect = (nodes: readonly FormulaNode[]): number[] | FormulaError => {
		const list: number[] = []
		const error = numbers(context, nodes, (value, times) => {
			if (times > MAX_TAIL) throw new Unsupported("an array too large")

			for (let k = 0; k < times; k++) list.push(value)
		})

		context.walked(list.length * SLOW_TEST)

		return error ?? list.sort((a, b) => a - b)
	}
	const only = args.length === 1 ? args[0] : undefined

	if (only === undefined || only.kind === "missing") return collect(args)

	const value = context.node(only)
	const nodes: FormulaNode[] = [{ kind: "given", value }]
	let known: readonly number[] | FormulaError | undefined

	if (isArray(value)) known = context.kept(value, "ascending", () => collect(nodes))
	else if (isRef(value) && !isSmall(value))
		known = context.kept(
			refKey(value),
			"ascending",
			() => collect(nodes),
			list => (list instanceof FormulaError ? 0 : list.length)
		)

	return known ?? collect(nodes)
}

// `keyed`: the criterion's keys (Criterion.equal, unequal), counted from the reference's kept counts in a pass, or its
// order (Criterion.order), found in the kept values of its type.
function counted(context: FunctionContext, value: FormulaValue, test: (value: Scalar) => boolean, keyed?: Criterion): number {
	if (isRef(value)) {
		const keys = keyed?.equal ?? keyed?.unequal
		const counts = keys === undefined ? undefined : context.kept(refKey(value), "counts", () => equalCounts(context, value))

		if (keys !== undefined && counts !== undefined) {
			let count = 0

			for (const key of keys) count += counts.get(key) ?? 0

			return keyed?.equal === undefined ? refRows(value) * refCols(value) - count : count
		}

		const ordered = keyed?.order === undefined ? undefined : countOrdered(context, value, keyed.order)

		if (ordered !== undefined) return ordered

		let count = 0
		let stored = 0

		context.host.forEach(value, (_row, _col, cell) => {
			stored++

			if (test(cell)) count++
		})

		context.walked(stored * (keyed?.slow === true ? SLOW_TEST : 1))

		// Blank cells the reference holds beyond the stored ones.
		return test(null) ? count + refRows(value) * refCols(value) - stored : count
	}

	const array = context.array(value)

	context.walked(array.values.length)

	return array.values.filter(test).length + (tailCells(array) > 0 && test(array.fill ?? null) ? tailCells(array) : 0)
}

// The most cells past an array's stored part a function visits one by one.
const MAX_TAIL = 1_048_576

// A vector's cells for a lookup: a blank rest past what it stores is left out (a blank never matches).
function vectorValues(array: FormulaArray): readonly Scalar[] {
	return (array.fill ?? null) === null ? array.values : denseValues(array, MAX_TAIL)
}

// --- Criteria (COUNTIF and friends: support.microsoft.com "COUNTIF function") ---

interface Criterion {
	test(value: Scalar): boolean
	// A plain equality's keys (equalKeys): the values it matches are those with one of them, and never a blank.
	readonly equal?: readonly string[]
	// A plain inequality's: it matches every cell, blanks included, but those with one of them.
	readonly unequal?: readonly string[]
	// An order's operator and operand: it matches values of the operand's type alone.
	readonly order?: Order
	// Whether a test costs more than comparing two numbers (SLOW_TEST).
	readonly slow?: boolean
}

interface Order {
	readonly op: string
	readonly operand: number | string
}

// What testing a value by its text's order or a pattern, and sorting it, costs in tests of a number (walked).
const SLOW_TEST = 5
// What a criterion costs in cells walked, beside those it is tested on, where its function is calculated for each cell of
// an array: reading it and finding what is kept for its range.
const LIFTED_CRITERION = 20

// The keys a stored value is counted under for the criteria's plain equalities: its type and value (text without case),
// and text that reads as a number under that number too (a numeric criterion's text matches it).
function equalKeys(context: FunctionContext, value: Scalar, add: (key: string) => void): void {
	if (value instanceof FormulaError) add(`e${String(value.code)}`)
	else if (typeof value === "number") add(`n${String(value)}`)
	else if (typeof value === "boolean") add(`b${String(value)}`)
	else if (typeof value === "string") {
		const number = context.numberOf(value)

		add(`s${value.toUpperCase()}`)

		if (number !== null) add(`t${String(number)}`)
	}
}

// In a pass, how many of a reference's cells an order holds for: by binary search among its numbers or its texts, kept in
// order once a second criterion asks.
function countOrdered(context: FunctionContext, ref: FormulaRef, { op, operand }: Order): number | undefined {
	if (isSmall(ref)) return undefined

	const type = typeof operand
	const values = context.kept(
		refKey(ref),
		`in order ${type}`,
		() => {
			const list: (number | string)[] = []

			context.host.forEach(ref, (_row, _col, value) => {
				if (typeof value === type) list.push(value as number | string)
			})

			return type === "number" ? (list as number[]).sort((a, b) => a - b) : list.sort(compareValues)
		},
		list => list.length,
		`${op}${String(operand)}`
	)

	if (values === undefined) return undefined

	const past = op === "<=" || op === ">"
	let low = 0
	let high = values.length

	// The first value not before the operand, or past it.
	while (low < high) {
		const middle = (low + high) >> 1
		const order = orderOf(values[middle] as number | string, operand)

		if (past ? order <= 0 : order < 0) low = middle + 1
		else high = middle
	}

	return op === "<" || op === "<=" ? low : values.length - low
}

// A value to an order's operand of its type.
function orderOf(value: number | string, operand: number | string): number {
	return typeof value === "number" && typeof operand === "number" ? value - operand : compareValues(value, operand)
}

// How many stored cells of a reference have each equality key.
function equalCounts(context: FunctionContext, ref: FormulaRef): Map<string, number> {
	const counts = new Map<string, number>()
	const add = (key: string): void => {
		counts.set(key, (counts.get(key) ?? 0) + 1)
	}

	context.host.forEach(ref, (_row, _col, value) => {
		equalKeys(context, value, add)
	})

	return counts
}

// A pattern's "*" and "?" as a matcher without regard to case ("~" makes the next character literal); null when it has
// none. A linear walk (find/match.ts), never a backtracking regular expression.
function wildcard(pattern: string): WildcardMatcher | null {
	return /[*?~]/u.test(pattern) ? wildcardMatcher(pattern, false) : null
}

// A number's equality in the criteria: itself, and text that reads as it.
function numberCriterion(context: FunctionContext, number: number): { matches(value: Scalar): boolean; readonly keys: readonly string[] } {
	return {
		matches: value => (typeof value === "string" ? context.numberOf(value) : value) === number,
		keys: [`n${String(number)}`, `t${String(number)}`]
	}
}

// The error a criterion names ("#N/A"); null for any other text that starts so.
function namedError(operand: string): FormulaError | null {
	if (!operand.startsWith("#")) return null

	const error = FormulaError.of(operand)

	return error.code === operand.trim().toUpperCase() ? error : null
}

function criterion(context: FunctionContext, raw: Scalar): Criterion {
	if (context.lifting) context.walked(LIFTED_CRITERION)

	if (raw instanceof FormulaError)
		return { test: value => value instanceof FormulaError && value.code === raw.code, equal: [`e${String(raw.code)}`] }

	// A blank criterion is 0.
	if (raw === null || typeof raw === "number") {
		const { matches, keys } = numberCriterion(context, raw ?? 0)

		return { test: matches, equal: keys }
	}

	if (typeof raw === "boolean") return { test: value => value === raw, equal: [`b${String(raw)}`] }

	const match = /^(<=|>=|<>|<|>|=)?([\s\S]*)$/u.exec(raw)
	const op = match?.[1] ?? ""
	const operand = match?.[2] ?? ""
	const upper = operand.toUpperCase()
	const number = context.numberOf(operand)
	const logical = upper === "TRUE" ? true : upper === "FALSE" ? false : null
	const error = namedError(operand)

	if (op === "" || op === "=") {
		if (operand === "") return { test: value => value === null || (op === "=" ? false : value === "") }
		if (number !== null) {
			const { matches, keys } = numberCriterion(context, number)

			return { test: matches, equal: keys }
		}

		if (logical !== null) return { test: value => value === logical, equal: [`b${String(logical)}`] }
		if (error !== null)
			return { test: value => value instanceof FormulaError && value.code === error.code, equal: [`e${String(error.code)}`] }

		const pattern = wildcard(operand)

		if (pattern === null) return { test: value => typeof value === "string" && value.toUpperCase() === upper, equal: [`s${upper}`] }

		return { test: value => typeof value === "string" && pattern.test(value, true), slow: true }
	}

	if (op === "<>") {
		if (operand === "") return { test: value => value !== null && value !== "" }
		if (number !== null) {
			const { matches, keys } = numberCriterion(context, number)

			return { test: value => !matches(value), unequal: keys }
		}

		if (logical !== null) return { test: value => value !== logical, unequal: [`b${String(logical)}`] }
		if (error !== null)
			return { test: value => !(value instanceof FormulaError && value.code === error.code), unequal: [`e${String(error.code)}`] }

		const pattern = wildcard(operand)

		if (pattern === null)
			return { test: value => !(typeof value === "string" && value.toUpperCase() === upper), unequal: [`s${upper}`] }

		return { test: value => !(typeof value === "string" && pattern.test(value, true)), slow: true }
	}

	const compare = (order: number): boolean => (op === "<" ? order < 0 : op === ">" ? order > 0 : op === "<=" ? order <= 0 : order >= 0)

	if (number !== null) return { test: value => typeof value === "number" && compare(value - number), order: { op, operand: number } }

	return { test: value => typeof value === "string" && compare(compareValues(value, operand)), order: { op, operand }, slow: true }
}

// One criteria pair over its range, by position in it (row-major): the stored cells that pass, and when a blank passes,
// the stored cells and the range's size, so the blank rest is never enumerated (a whole column is a million blanks).
interface CriteriaPair {
	readonly matches: ReadonlySet<number>
	// Null when a blank does not pass.
	readonly blanks: { readonly stored: ReadonlySet<number>; readonly size: number } | null
}

// A range and what its cells are to meet.
interface Criteria {
	readonly range: FormulaRef
	readonly rows: number
	readonly cols: number
	readonly criterion: Criterion
	// The criterion's value as text, its type included.
	readonly key: string
}

// The criteria given (range, criterion, range, criterion...), or #VALUE! when a range is no reference or differs from
// `shape`.
function criteriaGiven(context: FunctionContext, nodes: readonly FormulaNode[], shape: FormulaRef | null): Criteria[] | FormulaError {
	const list: Criteria[] = []

	for (let k = 0; k + 1 < nodes.length; k += 2) {
		const range = context.node(nodes[k] as FormulaNode)

		if (!isRef(range)) return FormulaError.VALUE

		const rows = refRows(range)
		const cols = refCols(range)

		if (shape !== null && (refRows(shape) !== rows || refCols(shape) !== cols)) return FormulaError.VALUE

		const raw = context.scalar(context.node(nodes[k + 1] as FormulaNode))

		list.push({
			range,
			rows,
			cols,
			criterion: criterion(context, raw),
			key: raw instanceof FormulaError ? raw.code : JSON.stringify(raw)
		})
	}

	return list
}

// Each criteria read over its whole range.
function criteriaPairs(context: FunctionContext, given: readonly Criteria[]): CriteriaPair[] {
	return given.map(({ range, rows, cols, criterion: test }) => {
		const matches = new Set<number>()
		const stored = test.test(null) ? new Set<number>() : null
		let read = 0

		context.host.forEach(range, (row, col, value) => {
			const index = (row - range.startRow) * cols + (col - range.startCol)

			read++
			stored?.add(index)

			if (test.test(value)) matches.add(index)
		})

		context.walked(read * (test.slow === true ? SLOW_TEST : 1))

		return { matches, blanks: stored === null ? null : { stored, size: rows * cols } }
	})
}

// Where a range's stored cells with each equality key (equalKeys) are, by position in it, ascending: a number alone where
// there is one.
type Positions = ReadonlyMap<string, number | readonly number[]>

// `by`: the set of criteria asked for (criteriaKey), whose result alone is kept while no other is.
function keptPositions(context: FunctionContext, { range, cols }: Criteria, by: string): Positions | undefined {
	if (isSmall(range)) return undefined

	let entries = 0

	return context.kept(
		refKey(range),
		"positions",
		() => {
			const positions = new Map<string, number | number[]>()
			let index = 0
			const add = (key: string): void => {
				const known = positions.get(key)

				entries++

				if (known === undefined) positions.set(key, index)
				else if (typeof known === "number") positions.set(key, [known, index])
				else known.push(index)
			}

			context.host.forEach(range, (row, col, value) => {
				index = (row - range.startRow) * cols + (col - range.startCol)
				equalKeys(context, value, add)
			})

			return positions
		},
		() => entries,
		by
	)
}

// The positions with any of a criterion's keys, ascending: a number's keys are held by different cells (equalKeys).
function positionsOf(positions: Positions, keys: readonly string[]): readonly number[] {
	const found = keys.map(key => positions.get(key) ?? []).filter(list => typeof list === "number" || list.length > 0)
	const only = found.length === 1 ? found[0] : undefined

	return typeof only === "object" ? only : found.flat().sort((a, b) => a - b)
}

// In a pass, the positions where all criteria hold, ascending: of the plain equalities whose ranges' positions are kept
// the one with the fewest, the others tested there alone. Null when there is none.
function keptMatches(context: FunctionContext, given: readonly Criteria[]): number[] | null {
	let fewest: readonly number[] | null = null
	let from: Criteria | null = null
	const by = criteriaKey(given)

	for (const one of given) {
		const { equal } = one.criterion
		const positions = equal === undefined ? undefined : keptPositions(context, one, by)

		if (equal === undefined || positions === undefined) continue

		const own = positionsOf(positions, equal)

		if (fewest === null || own.length < fewest.length) {
			fewest = own
			from = one
		}
	}

	if (fewest === null) return null

	context.walked(fewest.length * given.length * (given.some(one => one.criterion.slow === true) ? SLOW_TEST : 1))

	return fewest.filter(index =>
		given.every(one => {
			if (one === from) return true

			const row = Math.floor(index / one.cols)

			return row < one.rows && one.criterion.test(valueAt(context, one.range, one.cols, index))
		})
	)
}

// A set of criteria's values as a key.
function criteriaKey(given: readonly Criteria[]): string {
	return given.map(one => one.key).join()
}

// The value at a position of a reference `cols` columns wide.
function valueAt(context: FunctionContext, ref: FormulaRef, cols: number, index: number): Scalar {
	return context.host.value(ref.sheet, ref.startRow + Math.floor(index / cols), ref.startCol + (index % cols))
}

// `build`'s result for the criteria and `use` (what is made of them), kept for a pass: the cells of one row ask for the
// same.
function criteriaResult<T>(context: FunctionContext, use: string, given: readonly Criteria[], build: () => T): T {
	if (context.lifting || given.every(one => isSmall(one.range))) return build()

	return context.kept(`${use} ${given.map(one => refKey(one.range)).join()}`, criteriaKey(given), build) ?? build()
}

// Whether every pair holds at a position: a stored cell that passes, or a blank one where blanks pass.
function passes(pairs: readonly CriteriaPair[], index: number): boolean {
	for (const pair of pairs) {
		if (pair.matches.has(index)) continue

		const blanks = pair.blanks

		if (blanks === null || index >= blanks.size || blanks.stored.has(index)) return false
	}

	return true
}

// How many positions every pair holds at: those some pair stores, tested, and when every pair passes blanks, the ones
// blank in all of them, counted.
function countPassing(pairs: readonly CriteriaPair[]): number {
	if (pairs.length === 0) return 0

	// A pair blanks fail: only its passing cells can pass all.
	const strict = pairs.find(pair => pair.blanks === null)

	if (strict !== undefined) {
		let count = 0

		for (const index of strict.matches) if (passes(pairs, index)) count++

		return count
	}

	let size = Number.POSITIVE_INFINITY

	for (const pair of pairs) size = Math.min(size, pair.blanks?.size ?? 0)

	const seen = new Set<number>()
	let count = 0
	let storedInside = 0

	for (const pair of pairs) {
		for (const index of pair.blanks?.stored ?? []) {
			if (seen.has(index)) continue

			seen.add(index)

			if (index < size) storedInside++
			if (passes(pairs, index)) count++
		}
	}

	return count + size - storedInside
}

// How many positions meet the criteria (COUNTIFS).
function countMeeting(context: FunctionContext, given: readonly Criteria[]): number {
	return criteriaResult(context, "count", given, () => {
		const only = given.length === 1 ? given[0] : undefined
		const ordered = only?.criterion.order === undefined ? undefined : countOrdered(context, only.range, only.criterion.order)

		return ordered ?? keptMatches(context, given)?.length ?? countPassing(criteriaPairs(context, given))
	})
}

// The sum and count of the numbers of `range` where the criteria hold, or the first error there (SUMIF and friends).
function sumMeeting(
	context: FunctionContext,
	range: FormulaRef,
	given: readonly Criteria[]
): { readonly sum: number; readonly count: number } | FormulaError {
	const cols = refCols(range)

	return criteriaResult(context, `sum ${refKey(range)}`, given, () => {
		let sum = 0
		let count = 0
		let error: FormulaError | null = null
		const add = (value: Scalar): void => {
			if (value instanceof FormulaError) error ??= value
			else if (typeof value === "number") {
				sum += value
				count++
			}
		}
		const matches = keptMatches(context, given)

		if (matches !== null) for (const index of matches) add(valueAt(context, range, cols, index))
		else {
			const pairs = criteriaPairs(context, given)
			let read = 0

			context.host.forEach(range, (row, col, value) => {
				read++

				if (typeof value !== "number" && !(value instanceof FormulaError)) return
				if (passes(pairs, (row - range.startRow) * cols + (col - range.startCol))) add(value)
			})
			context.walked(read)
		}

		return error ?? { sum, count }
	})
}

// SUMIF and AVERAGEIF (range, criterion, sum range).
function sumIf(context: FunctionContext, args: readonly FormulaNode[]): { readonly sum: number; readonly count: number } | FormulaError {
	arity(args, 2, 3)

	const range = reference(context, args, 0)

	if (range === null) return FormulaError.VALUE

	const given = criteriaGiven(context, args.slice(0, 2), null)
	const target = args.length < 3 ? range : reference(context, args, 2)

	if (given instanceof FormulaError) return given
	if (target === null) return FormulaError.VALUE

	// The sum range takes the criteria range's size from its own top-left cell (support.microsoft.com "SUMIF").
	return sumMeeting(
		context,
		{ ...target, endRow: target.startRow + refRows(range) - 1, endCol: target.startCol + refCols(range) - 1 },
		given
	)
}

// SUMIFS and AVERAGEIFS (sum range, range, criterion...).
function sumIfs(context: FunctionContext, args: readonly FormulaNode[]): { readonly sum: number; readonly count: number } | FormulaError {
	const target = reference(context, args, 0)

	if (target === null) return FormulaError.VALUE

	const given = criteriaGiven(context, args.slice(1), target)

	return given instanceof FormulaError ? given : sumMeeting(context, target, given)
}

function sumOf(added: { readonly sum: number; readonly count: number } | FormulaError): number | FormulaError {
	return added instanceof FormulaError ? added : added.sum
}

function averageOf(added: { readonly sum: number; readonly count: number } | FormulaError): number | FormulaError {
	return added instanceof FormulaError ? added : added.count === 0 ? FormulaError.DIV0 : added.sum / added.count
}

// --- Lookup ---

// The key a value is found by in an exact lookup: equal keys are values equalValues finds equal, of one type (a
// number to Excel's 15 digits, as compareNumbers compares, text without case).
function exactKey(value: Exclude<Scalar, FormulaError | null>): string {
	if (typeof value === "number") return `n${String(Number(value.toPrecision(15)))}`
	if (typeof value === "string") return `s${value.toUpperCase()}`

	return `b${String(value)}`
}

// Each exact key's first index among the values (errors and blanks never match).
function firstIndexes(values: readonly Scalar[]): Map<string, number> {
	const firsts = new Map<string, number>()

	for (let i = 0; i < values.length; i++) {
		const value = values[i] ?? null

		if (value instanceof FormulaError || value === null) continue

		const key = exactKey(value)

		if (!firsts.has(key)) firsts.set(key, i)
	}

	return firsts
}

function lookupIndex(context: FunctionContext, values: readonly Scalar[], key: Scalar, mode: number): number {
	// Neither an error nor a blank matches anything.
	if (key instanceof FormulaError || key === null) return -1

	if (mode === 0) {
		const pattern = typeof key === "string" ? wildcard(key) : null

		// In a pass, the many cells looking a key up in the same values find it by the first index of each.
		const firsts = pattern === null ? context.kept(values, "firsts", () => firstIndexes(values)) : undefined

		if (firsts !== undefined) return firsts.get(exactKey(key)) ?? -1

		context.walked(values.length)

		for (let i = 0; i < values.length; i++) {
			const value = values[i] ?? null

			if (value instanceof FormulaError || value === null) continue
			if (
				pattern !== null
					? typeof value === "string" && pattern.test(value, true)
					: typeof value === typeof key && equalValues(value, key)
			)
				return i
		}

		return -1
	}

	// Sorted ascending (1) or descending (-1): the last value not past the key, by binary search over the values of the
	// key's type alone, the others left out and text in a sort's order, as the workbook's engine searches
	// (formula/functions/values.ts approximate).
	const comparable = (index: number): Exclude<Scalar, FormulaError> => {
		const value = values[index] ?? null

		return value instanceof FormulaError || typeof value !== typeof key ? null : value
	}
	const text = typeof key === "string" ? textOrder(key) : null
	let low = 0
	let high = values.length - 1
	let found = -1
	let exact = false

	while (low <= high) {
		const middle = (low + high) >> 1
		let index = middle
		let value = comparable(index)

		// The first comparable value from the middle on; none: what is left is below it.
		while (value === null && index < high) value = comparable(++index)

		if (value === null) {
			high = middle - 1

			continue
		}

		const order = text !== null && typeof value === "string" ? text(value) : compareValues(value, key)

		if (order === 0) {
			found = index
			exact = true
			low = index + 1
		} else if (mode > 0 ? order < 0 : order > 0) {
			if (!exact) found = index
			low = index + 1
		} else high = middle - 1
	}

	return found
}

// --- Dates ---

const dateScratch: DateParts = { year: 0, month: 0, day: 0, weekday: 0 }

function dateParts(context: FunctionContext, serial: number): DateParts | FormulaError {
	if (serial < 0 || serial >= 2_958_466) return FormulaError.NUM

	return serialDate(Math.floor(serial), context.host.date1904, dateScratch)
}

// DATE(year, month, day): years below 1900 add 1900; months and days past their range carry over.
function makeDate(context: FunctionContext, year: number, month: number, day: number): number | FormulaError {
	let y = Math.trunc(year)

	if (y < 0 || y > 9999) return FormulaError.NUM
	if (y < 1900) y += 1900

	const months = y * 12 + (Math.trunc(month) - 1)
	const first = dateSerial(Math.floor(months / 12), (((months % 12) + 12) % 12) + 1, 1, context.host.date1904)
	const serial = first + Math.trunc(day) - 1

	return serial < 0 ? FormulaError.NUM : serial
}

function addMonths(context: FunctionContext, serial: number, months: number, end: boolean): number | FormulaError {
	const parts = dateParts(context, serial)

	if (parts instanceof FormulaError) return parts

	const total = parts.year * 12 + parts.month - 1 + Math.trunc(months)
	const year = Math.floor(total / 12)
	const month = total - year * 12 + 1
	const nextFirst = dateSerial(month === 12 ? year + 1 : year, month === 12 ? 1 : month + 1, 1, context.host.date1904)
	const last = nextFirst - dateSerial(year, month, 1, context.host.date1904)

	return dateSerial(year, month, 1, context.host.date1904) + (end ? last : Math.min(parts.day, last)) - 1
}

function round(value: number, digits: number, mode: "half" | "down" | "up"): number {
	const factor = 10 ** Math.trunc(digits)
	const scaled = Number((Math.abs(value) * factor).toPrecision(15))
	const rounded = mode === "half" ? Math.floor(scaled + 0.5) : mode === "down" ? Math.floor(scaled) : Math.ceil(scaled)

	return (Math.sign(value) * rounded) / factor
}

function median(list: readonly number[]): number | FormulaError {
	if (list.length === 0) return FormulaError.NUM

	const middle = list.length >> 1

	return list.length % 2 === 1 ? (list[middle] ?? 0) : ((list[middle - 1] ?? 0) + (list[middle] ?? 0)) / 2
}

function nth(largest: boolean): SheetFunction {
	return lifted(at(1), (context, args) => {
		arity(args, 2, 2)

		const list = ascending(context, args.slice(0, 1))
		const k = numberArg(context, args, 1)

		if (list instanceof FormulaError) return list
		if (k instanceof FormulaError) return k

		const index = Math.ceil(k) - 1

		if (index < 0 || index >= list.length) return FormulaError.NUM

		return list[largest ? list.length - 1 - index : index] ?? FormulaError.NUM
	})
}

// The text in upper case with its places kept: a letter whose upper case is longer ("ß") stays as it is.
function upperInPlace(text: string): string {
	const upper = text.toUpperCase()

	if (upper.length === text.length) return upper

	let out = ""

	for (const char of text) {
		const own = char.toUpperCase()

		out += own.length === char.length ? own : char
	}

	return out
}

// CLEAN: the text without the first 32 (non-printing) characters of the 7-bit ASCII code.
function clean(text: string): string {
	let out = ""

	for (const char of text) if (char.charCodeAt(0) >= 32) out += char

	return out
}

// PROPER: the first letter of each word up, the rest down; a letter is what has a case.
function proper(text: string): string {
	let out = ""
	let after = false

	for (const char of text) {
		const lower = char.toLowerCase()
		const letter = lower !== char.toUpperCase()

		out += letter && !after ? char.toUpperCase() : lower
		after = letter
	}

	return out
}

function textFn(apply: (text: string) => Scalar): SheetFunction {
	return unaryFn((value, context) => {
		const text = context.text(value)

		if (text instanceof FormulaError) return text

		const result = apply(text)

		// Excel's text cap (UPPER of "ß" is longer than the text).
		return typeof result === "string" && result.length > SHEET_MAX_CELL_TEXT ? FormulaError.VALUE : result
	})
}

function isFn(test: (value: Scalar) => boolean): SheetFunction {
	return (context, args) => {
		arity(args, 1, 1)

		const value = arg(context, args, 0)

		// A reference to one cell tests that cell; to many, each (array formula).
		return context.map1(value, test)
	}
}

// N and T: of a reference its first cell alone, of an array each value.
function firstOrEach(context: FunctionContext, value: FormulaValue, apply: (value: Scalar) => Scalar): FormulaValue {
	return isRef(value) ? apply(context.scalar(value)) : context.map1(value, apply)
}

function reference(context: FunctionContext, args: readonly FormulaNode[], index: number): FormulaRef | null {
	const value = arg(context, args, index)

	return isRef(value) ? value : null
}

// An array's values for a logical fold: the rest past what it stores is one value, given as often as XOR needs.
function logicalItems(array: FormulaArray): readonly Scalar[] {
	const tail = tailCells(array)
	const fill = array.fill ?? null

	if (tail === 0 || fill === null) return array.values

	return [...array.values, ...(tail % 2 === 1 ? [fill] : [fill, fill])]
}

function logicalFold(
	context: FunctionContext,
	args: readonly FormulaNode[],
	combine: (acc: boolean, value: boolean) => boolean,
	start: boolean
): FormulaValue {
	if (args.length === 0) throw new Unsupported("a logical function without arguments")

	let acc = start
	let any = false

	for (const node of args) {
		const value = context.node(node)
		const items = isRef(value) || isArray(value) ? logicalItems(context.array(value)) : [value]

		for (const item of items) {
			if (item instanceof FormulaError) return item
			// Text and blanks in references are ignored; given directly, text must read as a logical.
			if ((isRef(value) || isArray(value)) && (item === null || typeof item === "string")) continue

			const truth = toBoolean(item)

			if (truth instanceof FormulaError) return truth

			acc = combine(acc, truth)
			any = true
		}
	}

	return any ? acc : FormulaError.VALUE
}

function lookupVector(array: FormulaArray, index: number, byRows: boolean): Scalar[] | FormulaError {
	// A blank rest is left out (a blank never matches); one that is something else is read whole.
	const whole = (array.fill ?? null) !== null

	if (whole && array.rows * array.cols > MAX_TAIL) throw new Unsupported("an array too large")

	if (byRows) {
		if (index < 0 || index >= array.cols) return FormulaError.REF

		return Array.from({ length: whole ? array.rows : storedRows(array) }, (_, r) => arrayAt(array, r, index))
	}

	if (index < 0 || index >= array.rows) return FormulaError.REF

	return Array.from({ length: whole ? array.cols : storedCols(array) }, (_, c) => arrayAt(array, index, c))
}

function vhlookup(byRows: boolean): SheetFunction {
	return lifted(at(0, 2, 3), (context, args) => {
		arity(args, 3, 4)

		const key = scalarArg(context, args, 0)
		const table = arg(context, args, 1)
		const index = numberArg(context, args, 2)
		const approximate = args.length < 4 ? true : toBoolean(scalarArg(context, args, 3))

		if (key instanceof FormulaError) return key
		if (index instanceof FormulaError) return index
		if (approximate instanceof FormulaError) return approximate
		if (index < 1) return FormulaError.VALUE

		// The table read once, and in a pass each vector of it made once.
		const array = context.array(table)
		const vector = (line: number): Scalar[] | FormulaError =>
			context.kept(array, `${byRows ? "col" : "row"} ${String(line)}`, () => lookupVector(array, line, byRows)) ??
			lookupVector(array, line, byRows)
		const keys = vector(0)
		const results = vector(Math.trunc(index) - 1)

		if (keys instanceof FormulaError) return keys
		if (results instanceof FormulaError) return results

		const found = lookupIndex(context, keys, key, approximate ? 1 : 0)

		return found < 0 ? FormulaError.NA : (results[found] ?? null)
	})
}

export const FUNCTIONS: ReadonlyMap<string, SheetFunction> = new Map<string, SheetFunction>([
	// --- Logical ---
	[
		"IF",
		(context, args) => {
			arity(args, 1, 3)

			return choose(
				context,
				arg(context, args, 0),
				() => (args.length < 2 ? true : (arg(context, args, 1) ?? 0)),
				() => (args.length < 3 ? false : (arg(context, args, 2) ?? 0))
			)
		}
	],
	[
		"IFS",
		(context, args) => {
			if (args.length < 2 || args.length % 2 !== 0) throw new Unsupported("IFS arguments")

			return firstTrue(context, args, 0)
		}
	],
	["AND", (context, args) => logicalFold(context, args, (acc, value) => acc && value, true)],
	["OR", (context, args) => logicalFold(context, args, (acc, value) => acc || value, false)],
	["XOR", (context, args) => logicalFold(context, args, (acc, value) => acc !== value, false)],
	[
		"NOT",
		unaryFn(value => {
			const truth = toBoolean(value)

			return truth instanceof FormulaError ? truth : !truth
		})
	],
	["TRUE", () => true],
	["FALSE", () => false],
	[
		"IFERROR",
		(context, args) => {
			arity(args, 2, 2)

			const value = arg(context, args, 0)

			return context.map2(value, arg(context, args, 1), (a, b) => (a instanceof FormulaError ? b : a))
		}
	],
	[
		"IFNA",
		(context, args) => {
			arity(args, 2, 2)

			return context.map2(arg(context, args, 0), arg(context, args, 1), (a, b) => (a === FormulaError.NA ? b : a))
		}
	],
	[
		"CHOOSE",
		lifted(
			at(0),
			(context, args) => {
				if (args.length < 2) throw new Unsupported("CHOOSE arguments")

				const index = numberArg(context, args, 0)

				if (index instanceof FormulaError) return index

				const at = Math.trunc(index)

				return at < 1 || at >= args.length ? FormulaError.VALUE : arg(context, args, at)
			},
			index => index > 0
		)
	],
	// --- Information ---
	["ISBLANK", isFn(value => value === null)],
	["ISERROR", isFn(value => value instanceof FormulaError)],
	["ISERR", isFn(value => value instanceof FormulaError && value !== FormulaError.NA)],
	["ISNA", isFn(value => value === FormulaError.NA)],
	["ISNUMBER", isFn(value => typeof value === "number")],
	["ISTEXT", isFn(value => typeof value === "string")],
	["ISNONTEXT", isFn(value => typeof value !== "string")],
	["ISLOGICAL", isFn(value => typeof value === "boolean")],
	[
		"ISREF",
		(context, args) => {
			arity(args, 1, 1)

			return isRef(arg(context, args, 0))
		}
	],
	["ISEVEN", numberFn(value => Math.trunc(value) % 2 === 0)],
	["ISODD", numberFn(value => Math.abs(Math.trunc(value)) % 2 === 1)],
	["NA", () => FormulaError.NA],
	[
		"N",
		(context, args) => {
			arity(args, 1, 1)

			return firstOrEach(context, arg(context, args, 0), value =>
				typeof value === "number" || value instanceof FormulaError ? value : value === true ? 1 : 0
			)
		}
	],
	[
		"T",
		(context, args) => {
			arity(args, 1, 1)

			return firstOrEach(context, arg(context, args, 0), value =>
				typeof value === "string" || value instanceof FormulaError ? value : ""
			)
		}
	],
	// --- Text ---
	["LEN", textFn(text => text.length)],
	["TRIM", textFn(text => text.replace(/ +/gu, " ").replace(/^ | $/gu, ""))],
	["UPPER", textFn(text => text.toUpperCase())],
	["LOWER", textFn(text => text.toLowerCase())],
	["PROPER", textFn(proper)],
	["CLEAN", textFn(clean)],
	[
		"LEFT",
		lifted(
			at(1),
			(context, args) => {
				arity(args, 1, 2)

				const count = numberArg(context, args, 1, 1)

				if (count instanceof FormulaError) return count
				if (count < 0) return FormulaError.VALUE

				return context.map1(arg(context, args, 0), value => {
					const text = context.text(value)

					return text instanceof FormulaError ? text : text.slice(0, Math.trunc(count))
				})
			},
			at(0)
		)
	],
	[
		"RIGHT",
		lifted(
			at(1),
			(context, args) => {
				arity(args, 1, 2)

				const count = numberArg(context, args, 1, 1)

				if (count instanceof FormulaError) return count
				if (count < 0) return FormulaError.VALUE

				return context.map1(arg(context, args, 0), value => {
					const text = context.text(value)

					return text instanceof FormulaError ? text : Math.trunc(count) === 0 ? "" : text.slice(-Math.trunc(count))
				})
			},
			at(0)
		)
	],
	[
		"MID",
		lifted(every, (context, args) => {
			arity(args, 3, 3)

			const text = textArg(context, args, 0)
			const start = numberArg(context, args, 1)
			const count = numberArg(context, args, 2)

			if (text instanceof FormulaError) return text
			if (start instanceof FormulaError) return start
			if (count instanceof FormulaError) return count
			if (start < 1 || count < 0) return FormulaError.VALUE

			return text.slice(Math.trunc(start) - 1, Math.trunc(start) - 1 + Math.trunc(count))
		})
	],
	[
		"SEARCH",
		lifted(
			at(0, 2),
			(context, args) => {
				arity(args, 2, 3)

				const find = textArg(context, args, 0)
				const start = numberArg(context, args, 2, 1)

				if (find instanceof FormulaError) return find
				if (start instanceof FormulaError) return start

				const pattern = wildcard(find)
				const needle = upperInPlace(find)

				return context.map1(arg(context, args, 1), value => {
					const text = context.text(value)

					if (text instanceof FormulaError) return text
					if (start < 1 || start > text.length + 1) return FormulaError.VALUE

					const from = Math.trunc(start) - 1
					const at = pattern === null ? upperInPlace(text).indexOf(needle, from) : pattern.search(text, from)

					return at < 0 ? FormulaError.VALUE : at + 1
				})
			},
			at(1)
		)
	],
	[
		"FIND",
		lifted(
			at(0, 2),
			(context, args) => {
				arity(args, 2, 3)

				const find = textArg(context, args, 0)
				const start = numberArg(context, args, 2, 1)

				if (find instanceof FormulaError) return find
				if (start instanceof FormulaError) return start

				return context.map1(arg(context, args, 1), value => {
					const text = context.text(value)

					if (text instanceof FormulaError) return text
					if (start < 1 || start > text.length + 1) return FormulaError.VALUE

					const at = text.indexOf(find, Math.trunc(start) - 1)

					return at < 0 ? FormulaError.VALUE : at + 1
				})
			},
			at(1)
		)
	],
	[
		"EXACT",
		(context, args) => {
			arity(args, 2, 2)

			return context.map2(arg(context, args, 0), arg(context, args, 1), (a, b) => {
				const x = context.text(a)
				const y = context.text(b)

				return x instanceof FormulaError ? x : y instanceof FormulaError ? y : x === y
			})
		}
	],
	[
		"CONCATENATE",
		lifted(every, (context, args) => {
			let text = ""

			for (let k = 0; k < args.length; k++) {
				const part = textArg(context, args, k)

				if (part instanceof FormulaError) return part
				if (text.length + part.length > SHEET_MAX_CELL_TEXT) return FormulaError.VALUE

				text += part
			}

			return text
		})
	],
	[
		"CONCAT",
		(context, args) => {
			let text = ""

			for (const node of args) {
				for (const value of denseValues(context.array(context.node(node)), MAX_TAIL)) {
					const part = context.text(value)

					if (part instanceof FormulaError) return part
					if (text.length + part.length > SHEET_MAX_CELL_TEXT) return FormulaError.VALUE

					text += part
				}
			}

			return text
		}
	],
	[
		"SUBSTITUTE",
		lifted(every, (context, args) => {
			arity(args, 3, 4)

			const text = textArg(context, args, 0)
			const from = textArg(context, args, 1)
			const to = textArg(context, args, 2)
			const which = args.length < 4 ? 0 : numberArg(context, args, 3)

			if (text instanceof FormulaError) return text
			if (from instanceof FormulaError) return from
			if (to instanceof FormulaError) return to
			if (which instanceof FormulaError) return which
			if (from === "") return text
			if (which === 0) {
				// The result's length counted before it is built: past the cap #VALUE!, never a huge string.
				if (to.length > from.length) {
					const grows = to.length - from.length
					let length = text.length

					for (let at = text.indexOf(from); at >= 0; at = text.indexOf(from, at + from.length)) {
						length += grows

						if (length > SHEET_MAX_CELL_TEXT) return FormulaError.VALUE
					}
				}

				const replaced = text.split(from).join(to)

				return replaced.length > SHEET_MAX_CELL_TEXT ? FormulaError.VALUE : replaced
			}
			if (which < 1) return FormulaError.VALUE

			let at = -1

			for (let k = 0; k < Math.trunc(which); k++) {
				at = text.indexOf(from, at + 1)

				if (at < 0) return text
			}

			if (text.length - from.length + to.length > SHEET_MAX_CELL_TEXT) return FormulaError.VALUE

			return text.slice(0, at) + to + text.slice(at + from.length)
		})
	],
	[
		"REPT",
		lifted(every, (context, args) => {
			arity(args, 2, 2)

			const text = textArg(context, args, 0)
			const count = numberArg(context, args, 1)

			if (text instanceof FormulaError) return text
			if (count instanceof FormulaError) return count
			if (count < 0 || text.length * Math.trunc(count) > SHEET_MAX_CELL_TEXT) return FormulaError.VALUE

			return text.repeat(Math.trunc(count))
		})
	],
	[
		"VALUE",
		(context, args) => {
			arity(args, 1, 1)

			// Text and numbers alone are read (a blank and a logical are not text that is a number).
			return context.map1(arg(context, args, 0), value =>
				value === null || typeof value === "boolean" ? FormulaError.VALUE : context.number(value)
			)
		}
	],
	[
		"TEXT",
		lifted(every, (context, args) => {
			arity(args, 2, 2)

			const value = scalarArg(context, args, 0)
			const code = textArg(context, args, 1)

			if (value instanceof FormulaError) return value
			if (code instanceof FormulaError) return code

			const number = typeof value === "boolean" ? FormulaError.VALUE : context.number(value)
			const shown = number instanceof FormulaError ? (context.text(value) as string) : number
			const format = numFmt(code)

			// Each "@" of the text section repeats the text: past the cap #VALUE! before the text is built.
			if (typeof shown === "string" && (format.text?.kind === SectionKind.TEXT || format.text?.kind === SectionKind.LITERAL)) {
				let length = 0

				for (const token of format.text.tokens) {
					if (token.kind === Tok.TEXT && (length += shown.length) > SHEET_MAX_CELL_TEXT) return FormulaError.VALUE
				}
			}

			const text = formatValue(shown, format, {
				date1904: context.host.date1904,
				...(context.host.numFmtLocale !== undefined && { locale: context.host.numFmtLocale })
			}).text

			return text.length > SHEET_MAX_CELL_TEXT ? FormulaError.VALUE : text
		})
	],
	["CHAR", numberFn(value => (value >= 1 && value <= 255 ? String.fromCharCode(Math.trunc(value)) : FormulaError.VALUE))],
	["CODE", textFn(text => (text === "" ? FormulaError.VALUE : text.charCodeAt(0)))],
	// --- Math ---
	[
		"SUM",
		(context, args) => {
			const totals = totalled(context, args, true)

			return totals instanceof FormulaError ? totals : totals.sum
		}
	],
	[
		"AVERAGE",
		(context, args) => {
			const totals = totalled(context, args, true)

			return totals instanceof FormulaError ? totals : totals.count === 0 ? FormulaError.DIV0 : totals.sum / totals.count
		}
	],
	[
		"MIN",
		(context, args) => {
			const totals = totalled(context, args, false)

			return totals instanceof FormulaError ? totals : totals.count === 0 ? 0 : totals.min
		}
	],
	[
		"MAX",
		(context, args) => {
			const totals = totalled(context, args, false)

			return totals instanceof FormulaError ? totals : totals.count === 0 ? 0 : totals.max
		}
	],
	[
		"MEDIAN",
		(context, args) => {
			const list = ascending(context, args)

			return list instanceof FormulaError ? list : median(list)
		}
	],
	[
		"PRODUCT",
		(context, args) => {
			let product: number | null = null

			return numbers(context, args, (value, times) => (product = (product ?? 1) * value ** times)) ?? product ?? 0
		}
	],
	[
		"COUNT",
		(context, args) => {
			let count = 0

			for (const node of args) {
				const value = context.node(node)

				if (isRef(value)) {
					const known = keptTotals(context, value)

					if (known !== undefined) count += known.count
					else context.host.forEach(value, (_row, _col, cell) => typeof cell === "number" && count++)
				} else if (isArray(value))
					count +=
						value.values.filter(item => typeof item === "number").length +
						(typeof value.fill === "number" ? tailCells(value) : 0)
				else if (value !== null && typeof context.number(value) === "number") count++
			}

			return count
		}
	],
	[
		"COUNTA",
		(context, args) => {
			let count = 0

			for (const node of args) {
				if (node.kind === "missing") continue

				const value = context.node(node)

				if (isRef(value)) {
					const known = keptTotals(context, value)

					if (known !== undefined) count += known.filled
					else context.host.forEach(value, (_row, _col, cell) => cell !== null && count++)
				} else if (isArray(value))
					count += value.values.filter(item => item !== null).length + ((value.fill ?? null) !== null ? tailCells(value) : 0)
				else count++
			}

			return count
		}
	],
	[
		"COUNTBLANK",
		(context, args) => {
			arity(args, 1, 1)

			return counted(context, arg(context, args, 0), value => value === null || value === "")
		}
	],
	[
		"SUMPRODUCT",
		(context, args) => {
			if (args.length === 0) throw new Unsupported("SUMPRODUCT arguments")

			const arrays = args.map(node => context.array(context.node(node)))
			const first = arrays[0] as FormulaArray

			if (arrays.some(array => array.rows !== first.rows || array.cols !== first.cols)) return FormulaError.VALUE

			// Over the part any array stores, then the rest at once: there every array is its fill.
			const rows = Math.max(...arrays.map(storedRows))
			const cols = Math.max(...arrays.map(storedCols))
			let sum = 0

			for (let r = 0; r < rows; r++) {
				for (let c = 0; c < cols; c++) {
					let product = 1

					for (const array of arrays) {
						const value = arrayAt(array, r, c)

						if (value instanceof FormulaError) return value

						product *= typeof value === "number" ? value : 0
					}

					sum += product
				}
			}

			const rest = first.rows * first.cols - rows * cols

			if (rest > 0) {
				let product = 1

				for (const array of arrays) {
					const value = array.fill ?? null

					if (value instanceof FormulaError) return value

					product *= typeof value === "number" ? value : 0
				}

				sum += product * rest
			}

			return sum
		}
	],
	["LARGE", nth(true)],
	["SMALL", nth(false)],
	[
		"MOD",
		(context, args) => {
			arity(args, 2, 2)

			return context.map2(arg(context, args, 0), arg(context, args, 1), (a, b) => {
				const x = context.number(a)
				const y = context.number(b)

				if (x instanceof FormulaError) return x
				if (y instanceof FormulaError) return y
				if (y === 0) return FormulaError.DIV0

				return x - y * Math.floor(x / y)
			})
		}
	],
	["ABS", numberFn(value => Math.abs(value))],
	["INT", numberFn(value => Math.floor(value))],
	["SIGN", numberFn(value => Math.sign(value))],
	["SQRT", numberFn(value => (value < 0 ? FormulaError.NUM : Math.sqrt(value)))],
	[
		"POWER",
		lifted(every, (context, args) => {
			arity(args, 2, 2)

			const x = numberArg(context, args, 0)
			const y = numberArg(context, args, 1)

			if (x instanceof FormulaError) return x
			if (y instanceof FormulaError) return y

			return power(x, y)
		})
	],
	...(["ROUND", "ROUNDDOWN", "ROUNDUP"] as const).map((name): [string, SheetFunction] => [
		name,
		lifted(
			at(1),
			(context, args) => {
				arity(args, 1, 2)

				const digits = numberArg(context, args, 1, 0)

				if (digits instanceof FormulaError) return digits

				return context.map1(arg(context, args, 0), value => {
					const number = context.number(value)

					return number instanceof FormulaError
						? number
						: round(number, digits, name === "ROUND" ? "half" : name === "ROUNDDOWN" ? "down" : "up")
				})
			},
			at(0)
		)
	]),
	...(["FLOOR", "CEILING"] as const).map((name): [string, SheetFunction] => [
		name,
		lifted(every, (context, args) => {
			arity(args, 1, 2)

			const value = numberArg(context, args, 0)
			const step = numberArg(context, args, 1, 1)

			if (value instanceof FormulaError) return value
			if (step instanceof FormulaError) return step
			if (step === 0) return 0
			if (value > 0 && step < 0) return FormulaError.NUM

			const units = value / step
			const whole = Number(units.toPrecision(15))

			return (name === "FLOOR" ? Math.floor(whole) : Math.ceil(whole)) * step
		})
	]),
	[
		"COUNTIF",
		lifted(at(1), (context, args) => {
			arity(args, 2, 2)

			const range = arg(context, args, 0)
			const test = criterion(context, scalarArg(context, args, 1))

			if (!isRef(range) && !isArray(range)) return FormulaError.VALUE

			return counted(context, range, value => test.test(value), test)
		})
	],
	[
		"COUNTIFS",
		lifted(odd, (context, args) => {
			if (args.length < 2 || args.length % 2 !== 0) throw new Unsupported("COUNTIFS arguments")

			const given = criteriaGiven(context, args, null)

			return given instanceof FormulaError ? given : countMeeting(context, given)
		})
	],
	["SUMIF", lifted(at(1), (context, args) => sumOf(sumIf(context, args)))],
	[
		"SUMIFS",
		lifted(evenPastFirst, (context, args) => {
			if (args.length < 3 || args.length % 2 !== 1) throw new Unsupported("SUMIFS arguments")

			return sumOf(sumIfs(context, args))
		})
	],
	["AVERAGEIF", lifted(at(1), (context, args) => averageOf(sumIf(context, args)))],
	[
		"AVERAGEIFS",
		lifted(evenPastFirst, (context, args) => {
			if (args.length < 3 || args.length % 2 !== 1) throw new Unsupported("AVERAGEIFS arguments")

			return averageOf(sumIfs(context, args))
		})
	],
	// --- Lookup and reference ---
	[
		"ROW",
		(context, args) => {
			arity(args, 0, 1)

			if (args.length === 0) return context.position.row + 1

			const ref = reference(context, args, 0)

			return ref === null ? FormulaError.VALUE : numbered(ref.startRow + 1, refRows(ref), true)
		}
	],
	[
		"COLUMN",
		(context, args) => {
			arity(args, 0, 1)

			if (args.length === 0) return context.position.col + 1

			const ref = reference(context, args, 0)

			return ref === null ? FormulaError.VALUE : numbered(ref.startCol + 1, refCols(ref), false)
		}
	],
	[
		"ROWS",
		(context, args) => {
			arity(args, 1, 1)

			const value = arg(context, args, 0)

			return isRef(value) ? refRows(value) : isArray(value) ? value.rows : 1
		}
	],
	[
		"COLUMNS",
		(context, args) => {
			arity(args, 1, 1)

			const value = arg(context, args, 0)

			return isRef(value) ? refCols(value) : isArray(value) ? value.cols : 1
		}
	],
	[
		"INDEX",
		(context, args) => {
			arity(args, 2, 3)

			const table = arg(context, args, 0)
			const row = numberArg(context, args, 1, 0)
			const col = numberArg(context, args, 2, 0)

			if (row instanceof FormulaError) return row
			if (col instanceof FormulaError) return col

			const rows = isRef(table) ? refRows(table) : isArray(table) ? table.rows : 1
			const cols = isRef(table) ? refCols(table) : isArray(table) ? table.cols : 1
			// One row or column: the single index runs along it.
			let r = Math.trunc(row)
			let c = Math.trunc(col)

			if (args.length === 2 && rows === 1) {
				c = r
				r = 1
			} else if (args.length === 2 && cols === 1) {
				c = 1
			}

			if (r < 0 || c < 0 || r > rows || c > cols) return FormulaError.REF

			if (isRef(table)) {
				return {
					kind: "ref",
					sheet: table.sheet,
					startRow: r === 0 ? table.startRow : table.startRow + r - 1,
					endRow: r === 0 ? table.endRow : table.startRow + r - 1,
					startCol: c === 0 ? table.startCol : table.startCol + c - 1,
					endCol: c === 0 ? table.endCol : table.startCol + c - 1
				}
			}

			if (r === 0 || c === 0) throw new Unsupported("INDEX of a whole array row or column")

			return isArray(table) ? arrayAt(table, r - 1, c - 1) : table
		}
	],
	[
		"MATCH",
		lifted(at(0, 2), (context, args) => {
			arity(args, 2, 3)

			const key = scalarArg(context, args, 0)
			const mode = numberArg(context, args, 2, 1)

			if (key instanceof FormulaError) return key
			if (mode instanceof FormulaError) return mode

			const array = context.array(arg(context, args, 1))

			if (array.rows !== 1 && array.cols !== 1) return FormulaError.NA

			const at = lookupIndex(
				context,
				context.kept(array, "vector", () => vectorValues(array)) ?? vectorValues(array),
				key,
				Math.sign(Math.trunc(mode))
			)

			return at < 0 ? FormulaError.NA : at + 1
		})
	],
	["VLOOKUP", vhlookup(true)],
	["HLOOKUP", vhlookup(false)],
	[
		"OFFSET",
		(context, args) => {
			arity(args, 3, 5)

			const base = reference(context, args, 0)
			const rows = numberArg(context, args, 1)
			const cols = numberArg(context, args, 2)

			if (base === null) return FormulaError.VALUE
			if (rows instanceof FormulaError) return rows
			if (cols instanceof FormulaError) return cols

			const height = numberArg(context, args, 3, refRows(base))
			const width = numberArg(context, args, 4, refCols(base))

			if (height instanceof FormulaError) return height
			if (width instanceof FormulaError) return width

			const startRow = base.startRow + Math.trunc(rows)
			const startCol = base.startCol + Math.trunc(cols)
			const h = Math.trunc(height)
			const w = Math.trunc(width)

			if (h === 0 || w === 0) return FormulaError.REF

			const endRow = startRow + (h > 0 ? h - 1 : h + 1)
			const endCol = startCol + (w > 0 ? w - 1 : w + 1)
			const top = Math.min(startRow, endRow)
			const left = Math.min(startCol, endCol)
			const bottom = Math.max(startRow, endRow)
			const right = Math.max(startCol, endCol)

			if (top < 0 || left < 0 || bottom >= SHEET_MAX_ROWS || right >= SHEET_MAX_COLS) return FormulaError.REF

			return { kind: "ref", sheet: base.sheet, startRow: top, startCol: left, endRow: bottom, endCol: right }
		}
	],
	[
		// A spill range reference (A1#, stored as _xlfn.ANCHORARRAY(A1)): the cells the dynamic array at the cell spills
		// over now; #REF! where the cell holds none, #SPILL! where the array is blocked, as the workbook's
		// engine reads it (formula/functions/spill.ts).
		"ANCHORARRAY",
		(context, args) => {
			arity(args, 1, 1)

			const value = arg(context, args, 0)

			if (value instanceof FormulaError) return value
			if (!isRef(value) || value.startRow !== value.endRow || value.startCol !== value.endCol) return FormulaError.REF

			const { sheet, startRow, startCol } = value
			const size = context.host.spill(sheet, startRow, startCol)

			if (size === null || size.rows < 1 || size.cols < 1) return FormulaError.REF

			const anchor = context.host.value(sheet, startRow, startCol)

			if (anchor === FormulaError.SPILL) return anchor

			const endRow = Math.min(SHEET_MAX_ROWS - 1, startRow + size.rows - 1)
			const endCol = Math.min(SHEET_MAX_COLS - 1, startCol + size.cols - 1)

			return { kind: "ref", sheet, startRow, startCol, endRow, endCol }
		}
	],
	[
		"INDIRECT",
		(context, args) => {
			arity(args, 1, 2)

			const text = textArg(context, args, 0)
			const a1 = args.length < 2 ? true : toBoolean(scalarArg(context, args, 1))

			if (text instanceof FormulaError) return text
			if (a1 instanceof FormulaError) return a1
			if (!a1) throw new Unsupported("INDIRECT in R1C1 style")

			// No reference this evaluator reads: the engine is asked only about text the formula itself writes, as it is built
			// first for that alone (formulaSheets); what a cell names is judged here, the same without an engine.
			const unread = (): FormulaError => {
				if (args[0] !== undefined && readsTable(args[0], context.position.sheet, context.host))
					throw new Unsupported("INDIRECT of what may be a table")

				return FormulaError.REF
			}
			let node: FormulaNode

			try {
				node = parseFormula(text).root
			} catch {
				return unread()
			}

			if (node.kind !== "area" && node.kind !== "name" && !(node.kind === "binary" && node.op === ":")) return FormulaError.REF
			if (namesMissingSheet(context, node)) return FormulaError.REF

			// The text is read as written: its references are where it says (relative ones taken from A1).
			const value = context.node(absolute(node))

			return isRef(value) ? value : node.kind === "name" && value === FormulaError.NAME ? unread() : FormulaError.REF
		}
	],
	[
		"ADDRESS",
		lifted(every, (context, args) => {
			arity(args, 2, 5)

			const row = numberArg(context, args, 0)
			const col = numberArg(context, args, 1)
			const kind = numberArg(context, args, 2, 1)
			const a1 = args.length < 4 || args[3]?.kind === "missing" ? true : toBoolean(scalarArg(context, args, 3))
			const sheet = args.length < 5 ? null : textArg(context, args, 4)

			if (row instanceof FormulaError) return row
			if (col instanceof FormulaError) return col
			if (kind instanceof FormulaError) return kind
			if (a1 instanceof FormulaError) return a1
			if (sheet instanceof FormulaError) return sheet
			if (!a1) throw new Unsupported("ADDRESS in R1C1 style")

			const r = Math.trunc(row)
			const c = Math.trunc(col)

			if (r < 1 || c < 1 || r > SHEET_MAX_ROWS || c > SHEET_MAX_COLS || kind < 1 || kind > 4) return FormulaError.VALUE

			const rowAbs = kind === 1 || kind === 2
			const colAbs = kind === 1 || kind === 3
			const address = `${colAbs ? "$" : ""}${columnName(c - 1)}${rowAbs ? "$" : ""}${String(r)}`

			if (sheet === null) return address
			if (/^[A-Za-z_][\w.]*$/u.test(sheet))
				return sheet.length + 1 + address.length > SHEET_MAX_CELL_TEXT ? FormulaError.VALUE : `${sheet}!${address}`

			// Quoted, each apostrophe doubled: the length is counted before the text is built.
			let quotes = 0

			for (let at = sheet.indexOf("'"); at !== -1; at = sheet.indexOf("'", at + 1)) quotes++

			if (sheet.length + quotes + 3 + address.length > SHEET_MAX_CELL_TEXT) return FormulaError.VALUE

			return `'${quotes === 0 ? sheet : sheet.replace(/'/gu, "''")}'!${address}`
		})
	],
	// --- Dates and times ---
	["TODAY", context => context.host.today()],
	["NOW", context => context.host.now()],
	[
		"DATE",
		lifted(every, (context, args) => {
			arity(args, 3, 3)

			const year = numberArg(context, args, 0)
			const month = numberArg(context, args, 1)
			const day = numberArg(context, args, 2)

			if (year instanceof FormulaError) return year
			if (month instanceof FormulaError) return month
			if (day instanceof FormulaError) return day

			return makeDate(context, year, month, day)
		})
	],
	...(["YEAR", "MONTH", "DAY"] as const).map((name): [string, SheetFunction] => [
		name,
		(context, args) => {
			arity(args, 1, 1)

			return context.map1(arg(context, args, 0), value => {
				const serial = context.number(value)

				if (serial instanceof FormulaError) return serial

				const parts = dateParts(context, serial)

				if (parts instanceof FormulaError) return parts

				return name === "YEAR" ? parts.year : name === "MONTH" ? parts.month : parts.day
			})
		}
	]),
	[
		"WEEKDAY",
		lifted(every, (context, args) => {
			arity(args, 1, 2)

			const serial = numberArg(context, args, 0)
			const type = numberArg(context, args, 1, 1)

			if (serial instanceof FormulaError) return serial
			if (type instanceof FormulaError) return type

			const parts = dateParts(context, serial)

			if (parts instanceof FormulaError) return parts

			// 0 Sunday .. 6 Saturday.
			const day = parts.weekday

			switch (Math.trunc(type)) {
				case 1:
				case 17:
					return day + 1
				case 2:
				case 11:
					return ((day + 6) % 7) + 1
				case 3:
					return (day + 6) % 7
				case 12:
				case 13:
				case 14:
				case 15:
				case 16:
					return ((day - (Math.trunc(type) - 10) + 7) % 7) + 1
				default:
					return FormulaError.NUM
			}
		})
	],
	...(["EDATE", "EOMONTH"] as const).map((name): [string, SheetFunction] => [
		name,
		lifted(every, (context, args) => {
			arity(args, 2, 2)

			const serial = numberArg(context, args, 0)
			const months = numberArg(context, args, 1)

			if (serial instanceof FormulaError) return serial
			if (months instanceof FormulaError) return months

			return addMonths(context, serial, months, name === "EOMONTH")
		})
	]),
	...(["HOUR", "MINUTE", "SECOND"] as const).map((name): [string, SheetFunction] => [
		name,
		numberFn(value => {
			if (value < 0) return FormulaError.NUM

			const seconds = Math.round((value - Math.floor(value)) * 86_400) % 86_400

			return name === "HOUR" ? Math.floor(seconds / 3600) : name === "MINUTE" ? Math.floor(seconds / 60) % 60 : seconds % 60
		})
	]),
	[
		"TIME",
		lifted(every, (context, args) => {
			arity(args, 3, 3)

			const hour = numberArg(context, args, 0)
			const minute = numberArg(context, args, 1)
			const second = numberArg(context, args, 2)

			if (hour instanceof FormulaError) return hour
			if (minute instanceof FormulaError) return minute
			if (second instanceof FormulaError) return second

			const total = Math.trunc(hour) * 3600 + Math.trunc(minute) * 60 + Math.trunc(second)

			return total < 0 ? FormulaError.NUM : (total % 86_400) / 86_400
		})
	],
	[
		"DAYS",
		lifted(every, (context, args) => {
			arity(args, 2, 2)

			const end = numberArg(context, args, 0)
			const start = numberArg(context, args, 1)

			if (end instanceof FormulaError) return end
			if (start instanceof FormulaError) return start

			return Math.floor(end) - Math.floor(start)
		})
	]
])

// Whether INDIRECT's text, as far as the formula itself writes it, may name a table, which this evaluator does not read: it
// holds a bracket, or is a name the workbook does not define. The workbook's engine then calculates the formula.
export function readsTable(text: FormulaNode, sheet: SheetId, host: Pick<FormulaHost, "definedName">): boolean {
	if (text.kind === "binary") return text.op === "&" && (readsBracket(text.left) || readsBracket(text.right))
	if (text.kind !== "value" || typeof text.value !== "string") return false
	if (readsBracket(text)) return true

	try {
		const { root } = parseFormula(text.value)

		return root.kind === "name" && root.sheet === null && host.definedName(root.name, sheet) === null
	} catch {
		return false
	}
}

function readsBracket(text: FormulaNode): boolean {
	if (text.kind === "binary") return readsBracket(text.left) || readsBracket(text.right)

	return text.kind === "value" && typeof text.value === "string" && text.value.includes("[")
}

// Whether a reference or name is on a sheet the workbook does not have.
function namesMissingSheet(context: FunctionContext, node: FormulaNode): boolean {
	if (node.kind === "binary") return namesMissingSheet(context, node.left) || namesMissingSheet(context, node.right)

	const sheet = node.kind === "area" ? node.ref.sheet : node.kind === "name" ? node.sheet : null

	return sheet !== null && context.host.sheetByName(sheet) === null
}

// A reference as INDIRECT reads it: every part absolute.
function absolute(node: FormulaNode): FormulaNode {
	if (node.kind === "area")
		return { kind: "area", ref: { ...node.ref, startRowAbs: true, startColAbs: true, endRowAbs: true, endColAbs: true } }
	if (node.kind === "binary") return { ...node, left: absolute(node.left), right: absolute(node.right) }

	return node
}
