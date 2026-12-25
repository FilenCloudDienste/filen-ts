import {
	CellError,
	EmptyValue,
	FunctionArgumentType,
	HyperFormula,
	SimpleRangeValue,
	type ImplementedFunctions,
	type SimpleCellAddress
} from "hyperformula"
import { CALL_FUNCTION, INDEX_REFERENCE_FUNCTION, INTERSECT_FUNCTION, OFFSET_FUNCTION, RANGE_FUNCTION } from "../../functions/engineNames"
import { MAX_ARRAY_CELLS } from "../../refs/formulaRefs"
import { noteNamedArray, noteNamedPart, type Plugin } from "./blankTails"
import { boundForPlace, cellRange, nameOf, placeOnly, readsInto, type IndirectRead } from "./indirect"
import {
	calcError,
	cellValue,
	childrenOf,
	chosenArgument,
	EvaluationSuspended,
	holdsUntold,
	many,
	naError,
	nameExpression,
	numError,
	SheetFunctionPlugin,
	trackLifts,
	truthOf,
	UNTOLD,
	unwrap,
	valueError,
	type NameHost,
	type PluginAst,
	type PluginCall,
	type PluginRange,
	type PluginScalar,
	type PluginState,
	type PluginValue
} from "./plugin"
import { joinToName } from "./reference"

// LET, LAMBDA and the functions that call a LAMBDA (MAP, REDUCE, SCAN, BYROW, BYCOL, MAKEARRAY, ISOMITTED), as
// support.microsoft.com defines them. A file stores the names these bind with the "_xlpm." prefix; the engine parses
// such a name as a defined name, which is looked up here first while the call that binds it is evaluated. A call of a
// bound LAMBDA (f(1), LAMBDA(x,x)(1)) reaches the engine as FILEN.CALL(f,1) (refs/formulaRefs.ts engineFormula).

// The prefix a file stores LET and LAMBDA names under ([MS-XLSX] 2.2.2: _xlpm.).
const PARAMETER = "_XLPM."

// The prefix a file declares an optional LAMBDA parameter ([y]) under (the same grammar's lambda-parameter-name:
// _xlop.); its uses have PARAMETER.
const OPTIONAL = "_XLOP."

// An argument left out of a call (f(1,), or an optional one not given), which ISOMITTED tells apart; read as an empty
// value.
const OMITTED = Symbol("omitted")

const NO_NAMES: ReadonlySet<string> = new Set()

// A LAMBDA: its parameters (upper case, with the prefix), those a call may leave out, its calculation, and the names in
// scope where it was written (lexical scope: a name bound after it is not seen by it).
// A function named in a LAMBDA's place (BYROW(A1:B3,SUM)), which a file stores as _xleta.SUM: called with any number
// of values (eta).
export class Lambda {
	readonly params: readonly string[]
	readonly body: PluginAst
	readonly scope: Scope | null
	readonly eta: string | null
	// What it was written in, the same each time it is read (its syntax tree, or the defined name's cell whose tree
	// the engine may give anew): what tells calls apart (callKey).
	readonly origin: object
	readonly optional: ReadonlySet<string>

	constructor(
		params: readonly string[],
		body: PluginAst,
		scope: Scope | null,
		eta: string | null = null,
		origin: object = body,
		optional: ReadonlySet<string> = NO_NAMES
	) {
		this.params = params
		this.body = body
		this.scope = scope
		this.eta = eta
		this.origin = origin
		this.optional = optional
	}

	// Whether it takes `count` values: one for each parameter, optional ones at the end left out.
	takes(count: number): boolean {
		return this.eta !== null || (count <= this.params.length && this.params.slice(count).every(name => this.optional.has(name)))
	}

	// Its parameters as text, the optional ones marked.
	signature(): string {
		return this.params.map(name => (this.optional.has(name) ? `[${name}]` : name)).join(",")
	}
}

// The prefix a file stores a function named in a LAMBDA's place under.
const ETA = "_XLETA."

// What a name holds. A reference is kept as one, a single cell too (a one-cell range, which the engine's evaluateAst
// reads out as its value), so that SUBTOTAL, ROW or OFFSET read where it is.
export type Bound = PluginValue | Lambda | typeof OMITTED

export interface Scope {
	readonly name: string
	readonly value: Bound
	readonly parent: Scope | null
}

// The names bound while a LET or a LAMBDA's calculation is evaluated (calculation is synchronous).
let scope: Scope | null = null

// LAMBDAs being calculated, one inside another, on the JavaScript stack.
let depth = 0

// Recursion (support.microsoft.com "LAMBDA function": "Excel can return a #NUM! error if there are too many recursive
// calls", with no number given). LAMBDA calls one inside another do not grow the JavaScript stack without end: once
// SUSPEND_AT expressions are being evaluated inside one another, the next call that is not known yet is set aside
// (Suspended, unwinding the stack) and calculated first from the bottom of the stack (drive), with its result kept for
// when the calls above it are calculated again. Calls are pure, so calculating one again gives what it gave. Every
// limit is counted, not a stack overflow, so a workbook calculates the same on every JavaScript engine:
// - MAX_LEVELS calls one inside another: the app's own number (Excel documents none), enough for recursion over a
//   cell's text (32,767 characters is past it: such recursion is #NUM!) or a list of a thousand rows;
// - MAX_NESTING expressions inside one another on the stack (a call that may not be set aside recurses there): under
//   the smallest stack the core runs on (a WebKit worker, about 240);
// - LAMBDA_STEPS expressions evaluated by one outermost call once it set a call aside: a bound on one cell's work,
//   the same whatever else recalculates with it.
// - DRAWN_STEPS expressions evaluated by one outermost call once it recursed that deep through a call that may not be
//   set aside, whose results are not kept: a LAMBDA calling itself twice makes a number of calls that doubles at each
//   level, which MAX_NESTING does not bound.
// Past any of them: #NUM!. A call whose calculation may draw a random number (RAND, RANDBETWEEN, RANDARRAY, through
// the LAMBDAs and defined names it reads too: reachesVolatile) is never set aside nor its result kept, so each call
// draws its own as in Excel: it recurses on the stack, up to MAX_NESTING. The other volatile functions (NOW, TODAY,
// OFFSET, INDIRECT, CELL, INFO) give the same value for the same arguments within a calculation, so their calls are.
let nesting = 0
export const MAX_NESTING = 128
const SUSPEND_AT = 48
export const MAX_LEVELS = 1_024
export const LAMBDA_STEPS = 20_000
const DRAWN_STEPS = 2_000_000

// LAMBDA calls one inside another, counted across those set aside.
let level = 0

// A call set aside, to calculate from the bottom of the stack: its key (callKey) and its level.
interface Pending {
	readonly lambda: Lambda
	readonly values: readonly Bound[]
	readonly key: string | null
	readonly level: number
}

// Thrown to unwind the stack to the drive under way (plugin.ts lets it through the functions it guards).
class Suspended extends EvaluationSuspended {
	readonly call: Pending

	constructor(call: Pending) {
		super()
		this.call = call
	}
}

// A call's result kept by its drive, with what it was called with (a key may be shared: sameCall tells them apart).
interface Known {
	readonly lambda: Lambda
	readonly values: readonly Bound[]
	readonly value: PluginValue | Lambda
}

// The drive under way: the results of the calls set aside, by key; whether one was set aside, and the steps it may
// still take from then on (LAMBDA_STEPS); the steps it may take once a call that may not be set aside recursed deep
// (DRAWN_STEPS), null before.
let driving: { readonly results: Map<string, Known[]>; suspended: boolean; steps: number; drawn: number | null } | null = null

// Keys finding calls by what they calculate: a LAMBDA's calculation (its syntax tree), the names in its scope and the
// values it is called with, an array by a hash of its values (sameCall confirms a match). Null for a value of a kind
// not known here.
const astIds = new WeakMap<object, number>()
const lambdaKeys = new WeakMap<Lambda, string | null>()
const arrayKeys = new WeakMap<object, string | null>()

let nextAstId = 1

function astId(ast: object): number {
	const known = astIds.get(ast)

	if (known !== undefined) return known

	const id = nextAstId++

	astIds.set(ast, id)

	return id
}

function valueKey(value: Bound): string | null {
	if (value === OMITTED) return "o"
	if (value === EmptyValue) return "e"
	if (typeof value === "number") return `n${String(value)}`
	if (typeof value === "boolean") return value ? "t" : "f"
	if (typeof value === "string")
		return value.length <= SAMPLED ? `s${String(value.length)}:${value}` : `S${String(value.length)}:${sampledHash(value)}`
	if (value instanceof Lambda) return lambdaKey(value)
	if (value instanceof CellError) return `x${value.type}:${value.message ?? ""}`
	if (value instanceof SimpleRangeValue) {
		const range = value.range

		if (range !== undefined) return `r${range.sheet},${range.start.row},${range.start.col},${range.end.row},${range.end.col}`

		return arrayKey(value)
	}

	if (typeof value === "object" && "val" in value) return `v${value.constructor.name}${String(value.val)}`

	return null
}

// Keys read a long text or a large array in samples, so a key costs the same however large its value: its length (or
// size) and an FNV-1a hash of SAMPLED characters (cells) at each end and SAMPLED spread between. Keys only find
// candidates: sameCall compares the values whole before a result is taken.
const SAMPLED = 64

function fnv(hash: number, text: string): number {
	let next = hash

	for (let i = 0; i < text.length; i++) next = Math.imul(next ^ text.charCodeAt(i), 0x01000193)

	return Math.imul(next ^ 0x2c, 0x01000193)
}

// Hashes of long texts already sampled (a list's texts are keyed again each call that drops one), up to SAMPLED_KEPT,
// for one drive (it lets them go as it ends, keeping no text alive); the engine's own string hash makes finding one
// cheap.
const sampledHashes = new Map<string, string>()
const SAMPLED_KEPT = 4_096

function sampledHash(text: string): string {
	const known = sampledHashes.get(text)

	if (known !== undefined) return known
	if (sampledHashes.size >= SAMPLED_KEPT) sampledHashes.clear()

	const hash = sampleHash(text)

	sampledHashes.set(text, hash)

	return hash
}

function sampleHash(text: string): string {
	const step = Math.max(1, Math.floor((text.length - 2 * SAMPLED) / SAMPLED))
	let hash = fnv(fnv(0x811c9dc5, text.slice(0, SAMPLED)), text.slice(-SAMPLED))

	for (let at = SAMPLED; at < text.length - SAMPLED; at += step) hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193)

	return (hash >>> 0).toString(36)
}

// An array's size and a hash of its cells' keys (SAMPLED of them at each end and between in a large one), once per
// array.
function arrayKey(value: SimpleRangeValue): string | null {
	const known = arrayKeys.get(value)

	if (known !== undefined) return known

	const width = value.width()
	const count = value.height() * width
	const data = value.data
	const step = count <= 3 * SAMPLED ? 1 : Math.max(1, Math.floor((count - 2 * SAMPLED) / SAMPLED))
	let hash = 0x811c9dc5
	let key: string | null = `a${String(value.height())}x${String(width)}`

	for (
		let at = 0;
		at < count && key !== null;
		at = at < SAMPLED || at >= count - SAMPLED ? at + 1 : Math.min(at + step, count - SAMPLED)
	) {
		const part = valueKey(data[Math.floor(at / width)]?.[at % width] ?? EmptyValue)

		if (part === null) key = null
		else hash = fnv(hash, part)
	}

	if (key !== null) key = `${key}#${(hash >>> 0).toString(36)}`

	arrayKeys.set(value, key)

	return key
}

// Whether two values are the same, an array cell by cell.
function sameBound(a: Bound, b: Bound): boolean {
	if (a === b) return true
	if (a instanceof Lambda || b instanceof Lambda) return a instanceof Lambda && b instanceof Lambda && sameLambda(a, b)
	if (a instanceof CellError || b instanceof CellError)
		return a instanceof CellError && b instanceof CellError && a.type === b.type && a.message === b.message
	if (a instanceof SimpleRangeValue || b instanceof SimpleRangeValue) {
		if (!(a instanceof SimpleRangeValue && b instanceof SimpleRangeValue)) return false

		const ra = a.range
		const rb = b.range

		if (ra !== undefined || rb !== undefined)
			return (
				ra !== undefined &&
				rb !== undefined &&
				ra.sheet === rb.sheet &&
				ra.start.row === rb.start.row &&
				ra.start.col === rb.start.col &&
				ra.end.row === rb.end.row &&
				ra.end.col === rb.end.col
			)
		if (a.height() !== b.height() || a.width() !== b.width()) return false

		const da = a.data
		const db = b.data

		return da.every((row, r) => row.every((cell, c) => sameBound(cell, db[r]?.[c] ?? EmptyValue)))
	}

	if (typeof a === "object" && typeof b === "object" && a !== null && b !== null && "val" in a && "val" in b)
		return a.constructor === b.constructor && a.val === b.val

	return false
}

function sameLambda(a: Lambda, b: Lambda): boolean {
	if (a === b) return true
	if (a.origin !== b.origin || a.eta !== b.eta || a.signature() !== b.signature()) return false

	let x = a.scope
	let y = b.scope

	for (; x !== null && y !== null; x = x.parent, y = y.parent) if (x.name !== y.name || !sameBound(x.value, y.value)) return false

	return x === null && y === null
}

// Whether a call kept is the one asked for.
function sameCall(known: Known, lambda: Lambda, values: readonly Bound[]): boolean {
	return (
		sameLambda(known.lambda, lambda) &&
		known.values.length === values.length &&
		known.values.every((value, index) => sameBound(value, values[index] as Bound))
	)
}

function lambdaKey(lambda: Lambda): string | null {
	const known = lambdaKeys.get(lambda)

	if (known !== undefined) return known

	let key: string | null = `L${String(astId(lambda.origin))}${lambda.eta ?? ""}(${lambda.signature()})`

	for (let at = lambda.scope; at !== null && key !== null; at = at.parent) {
		const value = valueKey(at.value)

		key = value === null ? null : `${key}${at.name}=${value};`
	}

	lambdaKeys.set(lambda, key)

	return key
}

function callKey(lambda: Lambda, values: readonly Bound[]): string | null {
	let key = lambdaKey(lambda)

	for (const value of values) {
		if (key === null) return null

		const part = valueKey(value)

		key = part === null ? null : `${key}|${part}`
	}

	return key
}

function lookup(name: string): Bound | undefined {
	for (let at = scope; at !== null; at = at.parent) if (at.name === name) return at.value

	return undefined
}

function within<T>(inner: Scope | null, work: () => T): T {
	const previous = scope

	scope = inner

	try {
		return work()
	} finally {
		scope = previous
	}
}

// Runs work as a formula of its own, outside the names, LAMBDA calls and drive under way.
function outermost<T>(work: () => T): T {
	const before = { depth, nesting, level, driving }

	depth = 0
	nesting = 0
	level = 0
	driving = null

	try {
		return within(null, work)
	} finally {
		;({ depth, nesting, level, driving } = before)
	}
}

function isCall(ast: PluginAst, name: string): ast is PluginAst & PluginCall {
	return ast.type === ("FUNCTION_CALL" as PluginAst["type"]) && "procedureName" in ast && ast.procedureName.toUpperCase() === name
}

// Each interpreter's evaluation of a syntax tree as install made it, a LAMBDA given as one.
const evaluations = new WeakMap<object, Evaluations>()

// Whether a syntax tree reaches a volatile function, and whether a LAMBDA's calls are pure (LambdaFunctions.pure).
const volatileAsts = new WeakMap<object, boolean>()
const pureLambdas = new WeakMap<Lambda, boolean>()

// A defined name's cell in the engine.
export interface NameVertex {
	getAddress(service: unknown): SimpleCellAddress
	getFormula(service: unknown): PluginAst
	setCellValue(value: unknown): unknown
}

// The engine's plugin members nameCell reads (protected on the class), on any plugin's instance.
interface NamePlugin {
	readonly config: { readonly useArrayArithmetic: boolean }
	readonly dependencyGraph: NameHost["dependencyGraph"] & {
		readonly lazilyTransformingAstService: { version(): number }
		getCellValue(address: SimpleCellAddress): unknown
	}
	readonly interpreter: NameHost["interpreter"]
}

interface NameCell {
	readonly cell: IndirectRead | null
	// Whether that cell is empty: a name's value is 0 then, as where it holds 0.
	readonly empty: boolean
	// The engine's count of the sheets' changes (rows, columns, sheets moved) it was read at.
	readonly version: number
	// Whether the name was not given a value since.
	current: boolean
	readonly again: () => IndirectRead | null
}

// The one cell each defined name read here gives (nameCell).
const nameCells = new WeakMap<object, NameCell>()
// What it gave when what reads the name was last calculated: a data table calculates the name for other values in between
// (nameMoved).
const settledCells = new WeakMap<object, NameCell>()

// The cell of the defined name `name` read on `sheet`; undefined for none, and for one holding no expression.
function nameVertex(host: Pick<NameHost, "interpreter" | "dependencyGraph">, name: string, sheet: number): NameVertex | undefined {
	const named = host.interpreter.namedExpressions.nearestNamedExpression(name, sheet)
	const vertex = named === undefined ? undefined : (host.dependencyGraph.addressMapping.getCell(named.address) as NameVertex | undefined)

	return typeof vertex?.getFormula === "function" ? vertex : undefined
}

// The names a syntax tree reads.
function namesIn(ast: PluginAst): ReadonlySet<string> {
	const names = new Set<string>()
	const stack = [ast]

	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		const name = nameOf(node)

		if (name === null) stack.push(...childrenOf(node))
		else names.add(name)
	}

	return names
}

// The one cell the expression of a defined name gives (null for none), kept until the name is calculated again or cells
// move: calculated for each formula binding the name, a name looking a rate up would be searched for thousands of times.
// Read as the name's own cell calculates it, which has recorded what it reads. `plugin`: any plugin's instance.
export function nameCell(plugin: object, vertex: NameVertex): IndirectRead | null {
	const host = plugin as NamePlugin
	const { config, dependencyGraph } = host
	const service = dependencyGraph.lazilyTransformingAstService
	const version = service.version()
	const known = nameCells.get(vertex)

	if (known?.current === true && known.version === version) return known.cell

	const state = {
		formulaAddress: vertex.getAddress(service),
		arraysFlag: config.useArrayArithmetic,
		formulaVertex: vertex
	} as unknown as PluginState
	const expression = vertex.getFormula(service)
	const read = (): PluginValue => argumentValue(host.interpreter, expression, state)
	const again = (): IndirectRead | null => nameCell(plugin, vertex)

	// None while it is read: a name defined by itself ends here.
	nameCells.set(vertex, { cell: null, empty: false, version, current: true, again })

	// Read before it, not from within its calculation, a chain of names takes little of the stack.
	followNames(plugin, expression, state.formulaAddress.sheet)

	const value = readsInto(
		() => {},
		() => trackLifts(() => outermost(read)).value
	)
	const range = value instanceof SimpleRangeValue ? value.range : undefined
	const cell =
		range !== undefined && range.start.row === range.end.row && range.start.col === range.end.col
			? { sheet: range.sheet, startRow: range.start.row, startCol: range.start.col, endRow: range.end.row, endCol: range.end.col }
			: null

	const empty =
		cell !== null && dependencyGraph.getCellValue({ sheet: cell.sheet, row: cell.startRow, col: cell.startCol }) === EmptyValue

	const made = { cell, empty, version, current: true, again }

	nameCells.set(vertex, made)

	if (!settledCells.has(vertex)) settledCells.set(vertex, made)

	// Every calculation of the name, the evaluator's, a circle's or a data table's, gives it a value, also the same again.
	if (!Object.hasOwn(vertex, "setCellValue")) {
		const set = vertex.setCellValue

		Object.defineProperty(vertex, "setCellValue", {
			value: function (this: NameVertex, value: unknown): unknown {
				const kept = nameCells.get(this)

				if (kept !== undefined) kept.current = false

				return set.call(this, value)
			}
		})
	}

	return cell
}

// Has a formula on `sheet` calculated again as a cell is emptied or filled that a name its syntax `ast` reads may give
// (nameMoved). `plugin`: any plugin's instance.
export function followNames(plugin: object, ast: PluginAst, sheet: number): void {
	const host = plugin as NamePlugin

	for (const name of namesIn(ast)) {
		const vertex = nameVertex(host, name, sheet)

		if (vertex !== undefined && mayKeep(vertex.getFormula(host.dependencyGraph.lazilyTransformingAstService))) nameCell(plugin, vertex)
	}
}

// Whether a vertex just calculated is a defined name read here that gives another cell than before, or one emptied or
// filled since: what reads it is calculated again though the name may have the same value (ROW of the name, COUNT of an
// empty cell given 0).
export function nameMoved(vertex: object): boolean {
	const known = nameCells.get(vertex)

	if (known === undefined || known.current) return false

	const settled = settledCells.get(vertex)
	const before = settled?.cell
	const after = known.again()
	const now = nameCells.get(vertex)

	if (now !== undefined) settledCells.set(vertex, now)
	if (settled?.empty !== now?.empty) return true

	return before?.sheet !== after?.sheet || before?.startRow !== after?.startRow || before?.startCol !== after?.startCol
}

// The functions that draw a new value each time they are called, even with the same arguments in one calculation
// (support.microsoft.com "RAND function", "RANDBETWEEN function", "RANDARRAY function").
const DRAWING = new Set(["RAND", "RANDBETWEEN", "RANDARRAY"])

function volatileFunction(name: string): boolean {
	return DRAWING.has(name.replace(/^(?:_XLFN\.|_XLWS\.|_XLETA\.)+/i, "").toUpperCase())
}

// IF(condition, value_if_true, [value_if_false]) with only the branch the condition takes calculated (an empty one 0, a
// missing one FALSE), as it is: an array, range or LAMBDA it gives is the result. Undefined where the engine's own IF is
// wanted: a condition that is an array (each of its values takes its own branch).
function ifBranch(ast: PluginCall, state: PluginState, evaluate: Evaluate, bound: EvaluateBound): PluginValue | Lambda | undefined {
	const [test, yes, no] = ast.args

	if (test === undefined || yes === undefined || ast.args.length > 3) return undefined

	const condition = evaluate(test, state)

	if (condition instanceof SimpleRangeValue) return undefined

	const taken = truthOf(condition)

	if (taken instanceof CellError) return taken
	if (taken === undefined) return valueError()

	const branch = taken ? yes : no

	if (branch === undefined) return false
	if (branch.type === ("EMPTY" as PluginAst["type"])) return 0

	return bound(branch, state)
}

type Evaluate = (ast: PluginAst, state: PluginState) => PluginValue
type EvaluateBound = (ast: PluginAst, state: PluginState) => PluginValue | Lambda

// The interpreter's evaluation in which LAMBDA, LET and FILEN.CALL give a LAMBDA as one (everything else reads it as
// #CALC!, as Excel does): `bound` with the bound names and choices read here, `engine` the engine's own calculation.
// `argument`: an argument's value, a LAMBDA or a reference kept as one (LambdaFunctions.bound).
interface Evaluations {
	readonly bound: EvaluateBound
	readonly engine: EvaluateBound
	readonly argument: EvaluateBound
}

// What an argument gives, evaluated once: one cell of the sheet kept as a reference to it (a one-cell range), which the
// engine's evaluateAst reads out as its value. `interpreter`: the engine's, of the plugin reading it.
export function argumentValue(interpreter: object, ast: PluginAst, state: PluginState): PluginValue {
	const value = (evaluations.get(interpreter) as Evaluations).argument(ast, state)

	return value instanceof Lambda ? calcError() : value
}

// The engine's aggregations (SUM, COUNT, COUNTA, AVERAGE, MAX, PRODUCT, STDEV, ...) read one cell by its syntax, an empty,
// logical or text one left out as in a range: a cell a name or a function gives is given to them as that cell. PRODUCT of
// no number is 0, as Excel's, not the 1 the engine starts from. Once.
let aggregationInstalled = false

function installAggregation(): void {
	if (aggregationInstalled) return

	aggregationInstalled = true

	interface Aggregation {
		readonly interpreter: object
		reduce(args: PluginAst[], state: PluginState, start: unknown, name: string, ...rest: unknown[]): unknown
		doCount(args: PluginAst[], state: PluginState): unknown
	}

	let owner = (HyperFormula.getFunctionPlugin("SUMSQ")?.prototype ?? null) as Partial<Aggregation> | null

	while (owner !== null && !Object.hasOwn(owner, "reduce")) owner = Object.getPrototypeOf(owner) as typeof owner

	const reduce = owner?.reduce

	if (owner === null || reduce === undefined) throw new Error("spreadsheet: the engine's aggregation was not found")

	owner.reduce = function (this: Aggregation, args, state, start, name, ...rest) {
		const { read, names, untold } = cellArguments(this.interpreter, args, state)

		// (arguments.ts installUntold tells it by the arguments as written.)
		if (untold && (name === "COUNT" || name === "COUNTA")) return UNTOLD

		return within(names, () => {
			const result = reduce.call(this, read, state, start, name, ...rest)

			return result === 1 && name === "PRODUCT" && this.doCount(read, state) === 0 ? 0 : result
		})
	}
}

// An aggregation's arguments with those giving one cell as that cell's syntax, and references out of their parentheses. One
// that may give a cell and gives anything else is evaluated by then: it is read by a name, bound in `names`. `untold`:
// whether one of those holds UNTOLD.
function cellArguments(
	interpreter: object,
	args: PluginAst[],
	state: PluginState
): { readonly read: PluginAst[]; readonly names: Scope | null; readonly untold: boolean } {
	let read = args
	let names = scope
	let untold = false

	const replace = (index: number, ast: PluginAst): void => {
		if (read === args) read = [...args]

		read[index] = ast
	}

	for (const [index, arg] of args.entries()) {
		const node = unwrap(arg)

		if (REFERENCES.has(node.type)) {
			if (node !== arg) replace(index, node)

			continue
		}

		if (!mayKeep(node)) continue

		const name = nameOf(node)
		const known = name === null ? undefined : lookup(name)
		const value = known ?? argumentValue(interpreter, node, state)
		const cell = cellNode(value)

		if (cell !== null) replace(index, cell)
		else if (known === undefined) {
			const given = `${PARAMETER}\u0004${String(index)}`

			names = { name: given, value, parent: names }
			untold ||= holdsUntold(value)
			replace(index, nameNode(given))
		}
	}

	return { read, names, untold }
}

// The one cell `value` is a reference to, as its syntax; null for anything else.
function cellNode(value: Bound): PluginAst | null {
	const range = value instanceof SimpleRangeValue && value.width() === 1 && value.height() === 1 ? value.range : undefined

	if (range === undefined) return null

	const { sheet, row, col } = range.start

	return { type: "CELL_REFERENCE", reference: { sheet, toSimpleCellAddress: () => ({ sheet, row, col }) } } as unknown as PluginAst
}

// The engine's interpreter reads a bound name as its value, before the defined names. `bound`: an argument's value, a
// LAMBDA kept as one (LambdaFunctions.bound); `chosen`: what IFS, CHOOSE or SWITCH gives (LambdaFunctions.chosen).
function install(
	interpreter: object,
	bound: EvaluateBound,
	chosen: (call: PluginCall, state: PluginState) => PluginValue | Lambda
): Evaluations {
	const known = evaluations.get(interpreter)

	if (known !== undefined) return known

	installAggregation()

	const host = interpreter as { evaluateAstWithoutPostprocessing: Evaluate }
	// (LambdaFunctions' own methods give a Lambda through it.)
	const evaluate = host.evaluateAstWithoutPostprocessing.bind(interpreter) as EvaluateBound

	const engine: EvaluateBound = (ast, state) => {
		if (depth === 0) return evaluate(ast, state)
		if (nesting >= MAX_NESTING) return numError()
		// Recursion set aside has its budget of steps.
		if (driving?.suspended === true && driving.steps-- <= 0) return numError()
		if (driving !== null && driving.drawn !== null && driving.drawn-- <= 0) return numError()

		nesting++

		try {
			return evaluate(ast, state)
		} finally {
			nesting--
		}
	}

	const evaluateBound: EvaluateBound = (ast, state) => {
		if (scope !== null && ast.type === ("NAMED_EXPRESSION" as PluginAst["type"]) && "expressionName" in ast) {
			const value = lookup(ast.expressionName.toUpperCase())

			if (value === OMITTED) return EmptyValue
			if (value !== undefined) return value
		}

		if (depth === 0) return evaluate(ast, state)
		if (nesting >= MAX_NESTING) return numError()
		// Inside a LAMBDA, IF, IFS, CHOOSE and SWITCH calculate the argument they give alone, as Excel does: the engine's
		// calculate each, so a recursion's last call would go on calling itself in the one not taken.
		if (isCall(ast, "IF")) {
			const taken = ifBranch(ast, state, (node, at) => (interpreter as { evaluateAst: Evaluate }).evaluateAst(node, at), bound)

			if (taken !== undefined) return taken
		} else if (ast.type === ("FUNCTION_CALL" as PluginAst["type"]) && SELECTING.has((ast as unknown as PluginCall).procedureName))
			return chosen(ast as unknown as PluginCall, state)

		return engine(ast, state)
	}

	host.evaluateAstWithoutPostprocessing = (ast, state) => {
		const value = evaluateBound(ast, state)

		return value instanceof Lambda ? calcError() : value
	}

	const made: Evaluations = { bound: evaluateBound, engine, argument: bound }

	evaluations.set(interpreter, made)

	return made
}

// Arguments evaluated here, as each call needs them; their references are still the formula's dependencies (the
// engine's doesNotNeedArgumentsToBeComputed would drop those).
const LAZY = { vectorizationForbidden: true } as const
const ANY = { argumentType: FunctionArgumentType.ANY } as const

// A name's syntax.
function nameNode(name: string): PluginAst {
	return { type: "NAMED_EXPRESSION", expressionName: name } as unknown as PluginAst
}

function sizeOf(value: PluginValue): [number, number] {
	return value instanceof SimpleRangeValue ? [value.height(), value.width()] : [1, 1]
}

function result(rows: PluginScalar[][]): PluginValue {
	return rows.length === 1 && rows[0]?.length === 1 ? (rows[0][0] ?? EmptyValue) : SimpleRangeValue.onlyValues(rows)
}

const SELECTING: ReadonlySet<string> = new Set(["IF", "IFS", "CHOOSE", "SWITCH"])

// The arguments a call of SELECTING may give as its result.
function choices(call: PluginCall): readonly PluginAst[] {
	const last = call.args.length - 1

	if (call.procedureName === "IFS") return call.args.filter((_, index) => index % 2 === 1)
	if (call.procedureName === "SWITCH") return call.args.filter((_, index) => index > 0 && (index % 2 === 0 || index === last))

	return call.args.slice(1)
}

// The functions whose result may be a LAMBDA or a reference, besides those of SELECTING, which give one of their choices.
const KEPT: ReadonlySet<string> = new Set([
	"LAMBDA",
	"LET",
	CALL_FUNCTION,
	"INDEX",
	"INDIRECT",
	"XLOOKUP",
	OFFSET_FUNCTION,
	RANGE_FUNCTION,
	INDEX_REFERENCE_FUNCTION
])

const WHOLE: ReadonlySet<string> = new Set(["COLUMN_RANGE", "ROW_RANGE"])
const REFERENCES: ReadonlySet<string> = new Set(["CELL_REFERENCE", "CELL_RANGE", ...WHOLE])

const keptAsts = new WeakMap<PluginAst, boolean>()

// Whether an expression may give a LAMBDA or a reference, told from its syntax alone, once for each.
function mayKeep(ast: PluginAst): boolean {
	const node = unwrap(ast)

	if (REFERENCES.has(node.type) || node.type === ("NAMED_EXPRESSION" as PluginAst["type"])) return true
	if (node.type !== ("FUNCTION_CALL" as PluginAst["type"])) return false

	const known = keptAsts.get(node)

	if (known !== undefined) return known

	const call = node as unknown as PluginCall
	const may = KEPT.has(call.procedureName) || (SELECTING.has(call.procedureName) && choices(call).some(mayKeep))

	keptAsts.set(node, may)

	return may
}

const DIGITS = /^\d+$/

// The syntax of one value (or none), the same however often it is read.
const ONE_VALUE: ReadonlySet<string> = new Set(["NUMBER", "STRING", "EMPTY", "CELL_REFERENCE"])

// What stands for a return_array of one cell and for if_not_found as XLOOKUP is calculated (LambdaFunctions.found), told
// apart in its result from any value.
const FOUND = `${PARAMETER}\u0003FOUND`
const MISSING = `${PARAMETER}\u0003MISSING`

// What stands for `array` as XLOOKUP's return_array: of its size but without its values, it tells `taken` the position
// of each row (column, `across`) read.
function positionsOf(array: SimpleRangeValue, taken: (position: number, across: boolean) => void): SimpleRangeValue {
	const read = (key: string | symbol, across: boolean): boolean => {
		if (typeof key !== "string" || !DIGITS.test(key)) return false

		taken(Number(key), across)

		return true
	}
	const row = new Proxy([] as unknown[], {
		get: (target, key, receiver) => (read(key, true) ? 0 : Reflect.get(target, key, receiver))
	})
	// The engine reads a row by its position, and a column of every row through map.
	const rows = new Proxy([row] as unknown[], {
		get: (target, key, receiver) =>
			read(key, false) ? [0] : key === "map" ? target.map.bind(target) : Reflect.get(target, key, receiver)
	})

	return Object.create(array, { range: { value: undefined }, data: { value: rows } }) as SimpleRangeValue
}

export class LambdaFunctions extends SheetFunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		LET: { method: "let", parameters: [ANY], repeatLastArgs: 1, ...LAZY },
		LAMBDA: { method: "lambda", parameters: [ANY], repeatLastArgs: 1, ...LAZY },
		[CALL_FUNCTION]: { method: "call", parameters: [ANY], repeatLastArgs: 1, ...LAZY },
		ISOMITTED: { method: "isomitted", parameters: [ANY], ...LAZY },
		MAP: { method: "map", parameters: [ANY], repeatLastArgs: 1, ...LAZY },
		REDUCE: { method: "reduce", parameters: [ANY], repeatLastArgs: 1, ...LAZY },
		SCAN: { method: "scan", parameters: [ANY], repeatLastArgs: 1, ...LAZY },
		BYROW: { method: "byrow", parameters: [ANY], repeatLastArgs: 1, ...LAZY },
		BYCOL: { method: "bycol", parameters: [ANY], repeatLastArgs: 1, ...LAZY },
		MAKEARRAY: { method: "makearray", parameters: [ANY], repeatLastArgs: 1, ...LAZY }
	}

	private readonly evaluateBound: EvaluateBound
	private readonly evaluateEngine: EvaluateBound

	constructor(interpreter: ConstructorParameters<typeof SheetFunctionPlugin>[0]) {
		super(interpreter)

		const { bound, engine } = install(
			interpreter,
			(ast, state) => this.bound(ast, state),
			(call, state) => this.chosen(call, state)
		)

		this.evaluateBound = bound
		this.evaluateEngine = engine
	}

	// What an argument evaluates to, a LAMBDA (written there, a name holding one, or given by a call) kept as one, and a
	// reference as one.
	protected bound(ast: PluginAst, state: PluginState): PluginValue | Lambda {
		const node = unwrap(ast)

		if (isCall(node, "LAMBDA")) return this.closure(node)

		const name = nameOf(node)

		if (name !== null) {
			const value = lookup(name)

			if (value instanceof Lambda) return value
			if (value === undefined && name.startsWith(ETA) && name.length > ETA.length)
				return new Lambda([], node, null, name.slice(ETA.length))
			if (value === undefined && !name.startsWith(PARAMETER)) {
				const named = this.namedLambda(name, state)

				if (named !== null) return named

				const defined = nameExpression(this as unknown as NameHost, node, state.formulaAddress.sheet)

				if (defined !== null)
					return this.named(defined.expression, defined.vertex as NameVertex, this.evaluateAst(node, state), state)
			}
		} else if (node.type === ("CELL_REFERENCE" as PluginAst["type"])) return this.cell(node, this.evaluateAst(node, state), state)
		else if (node.type === ("FUNCTION_CALL" as PluginAst["type"])) {
			const call = node as unknown as PluginCall

			if (call.procedureName === "INDEX" && call.args.length > 0) return this.index(call, state)

			// Inside a LAMBDA, evaluateBound follows them.
			if (depth === 0 && SELECTING.has(call.procedureName) && mayKeep(node)) return this.chosen(call, state)

			if (call.procedureName === "XLOOKUP" && call.args[2] !== undefined && mayKeep(call.args[2]))
				return this.found(call, call.args[2], state)
		}

		return this.settled(this.evaluateBound(node, state), state)
	}

	// A value as evaluateAst gives it, but a LAMBDA or a one-cell reference kept as it is.
	private settled(value: PluginValue | Lambda, state: PluginState): PluginValue | Lambda {
		if (value instanceof Lambda || typeof value === "string" || typeof value === "boolean" || value === EmptyValue) return value
		if (typeof value === "number" && value !== 0 && Number.isFinite(value)) return value
		if (value instanceof SimpleRangeValue && (value.range !== undefined || value.width() > 1 || value.height() > 1)) return value

		const name = `${PARAMETER}\u0001`

		return within({ name, value, parent: null }, () => this.evaluateAst(nameNode(name), state))
	}

	// `value`, read from the cell `ast` refers to, as a reference to the cell, or to the whole column or row read as its one
	// cell where it is empty; `value` where `ast` is neither.
	private cell(ast: PluginAst, value: PluginValue, state: PluginState): PluginValue {
		if (!(value instanceof SimpleRangeValue) && WHOLE.has(ast.type)) {
			const whole = this.evaluateEngine(ast, state)

			return whole instanceof SimpleRangeValue ? whole : value
		}

		if (value instanceof SimpleRangeValue || ast.type !== ("CELL_REFERENCE" as PluginAst["type"]) || !("reference" in ast)) return value

		const at = ast.reference.toSimpleCellAddress(state.formulaAddress)

		return at.row < 0 || at.col < 0 ? value : this.cellAt(at.sheet, at.row, at.col, value)
	}

	// `value`, a defined name's, as a reference where its expression `ast` gives one cell. Not one drawing a random
	// number: calculated for its cell, it would give another than the value's.
	private named(ast: PluginAst, vertex: NameVertex, value: PluginValue, state: PluginState): PluginValue {
		if (value instanceof SimpleRangeValue || WHOLE.has(ast.type)) return this.cell(ast, value, state)
		if (!REFERENCES.has(ast.type)) {
			if (ast.type !== ("FUNCTION_CALL" as PluginAst["type"]) || !mayKeep(ast)) return value
			if (this.reachesVolatile(ast, state, new Set())) return value
		}

		// The name whose cell it is: one defined as it alone keeps its value where the cell moves to an equal one.
		joinToName(this as unknown as NameHost, vertex, state)

		const cell = nameCell(this, vertex)
		const range = cell === null ? null : cellRange(cell)

		if (range === null) return value

		// An empty cell's 0 is the name's alone.
		return value === 0
			? SimpleRangeValue.onlyRange(range, this.dependencyGraph)
			: new SimpleRangeValue([[value]], range, this.dependencyGraph, undefined)
	}

	private cellAt(sheet: number, row: number, col: number, value: PluginScalar): PluginValue {
		const range = cellRange({ sheet, startRow: row, startCol: col, endRow: row, endCol: col })

		return range === null ? value : new SimpleRangeValue([[value]], range, this.dependencyGraph, undefined)
	}

	// INDEX as a reference where its array is one and it picks one place of it, each argument evaluated once.
	private index(call: PluginCall, state: PluginState): PluginValue | Lambda {
		let inner = scope
		let reference = false
		const args = call.args.map((arg, position) => {
			if (arg.type === ("EMPTY" as PluginAst["type"])) return arg

			const value = position === 0 ? this.bound(arg, state) : this.evaluateAst(arg, state)
			const name = `${PARAMETER}\u0001${String(position)}`

			if (position === 0) reference = value instanceof SimpleRangeValue && value.range !== undefined
			else if (value instanceof SimpleRangeValue) reference = false

			inner = { name, value, parent: inner }

			return nameNode(name)
		})
		const node = { ...call, procedureName: reference ? INDEX_REFERENCE_FUNCTION : call.procedureName, args } as unknown as PluginAst

		return within(inner, () => this.settled(this.evaluateBound(node, state), state))
	}

	// What IF, IFS, CHOOSE or SWITCH gives: the argument it chooses, a LAMBDA or reference kept as one, the others not
	// calculated. Where it chooses none whole (an array test), the engine's own on the tests calculated already.
	private chosen(call: PluginCall, state: PluginState): PluginValue | Lambda {
		const tests: PluginAst[] = []
		const values: PluginValue[] = []
		const test: Evaluate = (ast, at) => {
			const value = this.evaluateAst(ast, at)

			tests.push(ast)
			values.push(value)

			return value
		}

		if (call.procedureName === "IF") {
			const taken = ifBranch(call, state, test, (branch, at) => this.bound(branch, at))

			if (taken !== undefined) return taken
		} else {
			const choice = chosenArgument({ evaluateAst: test, arithmeticHelper: this.arithmeticHelper }, call, state)

			if (choice instanceof CellError) return choice
			if (choice !== null && choice !== undefined) return this.bound(choice, state)
		}

		let inner = scope
		const args = call.args.map(arg => {
			const index = tests.indexOf(arg)

			if (index < 0) return arg

			const name = `${PARAMETER}\u0002${String(index)}`

			this.note(values[index] as PluginValue, arg, state)
			inner = { name, value: values[index] as PluginValue, parent: inner }

			return nameNode(name)
		})
		const node = { ...call, args } as unknown as PluginAst

		return within(inner, () => this.settled(this.evaluateEngine(node, state), state))
	}

	// XLOOKUP, its return_array `given`, as a reference where that is one: the row (column) of it at the position the
	// engine's own search finds, and if_not_found, where it gives that, as a reference where that is one. Its own result
	// for an array of values looked up.
	private found(call: PluginCall, given: PluginAst, state: PluginState): PluginValue | Lambda {
		const array = this.bound(given, state)
		const range = array instanceof SimpleRangeValue ? array.range : undefined
		const missing = call.args[3] !== undefined && mayKeep(call.args[3]) ? call.args[3] : undefined
		let inner = scope
		let several = false
		let place: PluginRange | null = null

		// The arguments an array gives a result for each value of, evaluated once: one that is an array is searched for as
		// the engine does.
		const args = call.args.map((arg, position) => {
			if (position === 1 || position === 2 || arg === missing || ONE_VALUE.has(arg.type)) return arg

			const value = this.evaluateAst(arg, state)
			const name = `${PARAMETER}\u0003${String(position)}`

			several ||= state.arraysFlag && many(value)
			this.note(value, arg, state)
			inner = { name, value, parent: inner }

			return nameNode(name)
		})
		const search = (from: PluginValue | Lambda, notFound = missing): PluginValue | Lambda => {
			const name = `${PARAMETER}\u0003`
			const node = {
				...call,
				args: args.map((arg, position) => (position === 2 ? nameNode(name) : arg === missing ? notFound : arg))
			} as unknown as PluginAst

			return within({ name, value: from, parent: { name: MISSING, value: MISSING, parent: inner } }, () =>
				this.evaluateBound(node, state)
			)
		}

		// An array of values looked up gives a value of each one's line.
		if (several || (range === undefined && missing === undefined)) return this.settled(search(array), state)

		const one = range !== undefined && sizeOf(array as PluginValue).every(size => size === 1)
		const from =
			range === undefined
				? array
				: one
					? FOUND
					: positionsOf(array as SimpleRangeValue, (position, across) => {
							place = across
								? range.rangeWithSameHeight(range.start.col + position, 1)
								: range.rangeWithSameWidth(range.start.row + position, 1)
						})
		const result = search(from, nameNode(MISSING))
		const only = result instanceof SimpleRangeValue ? result.data[0]?.[0] : result

		if (only === MISSING && missing !== undefined) return this.bound(missing, state)
		if (only === FOUND && one) return array

		return place === null || !(result instanceof SimpleRangeValue)
			? this.settled(result, state)
			: SimpleRangeValue.onlyRange(place, this.dependencyGraph)
	}

	// The LAMBDA a defined name holds (Excel's Name Manager: =LAMBDA(x,x+1) named MyFn, called as MyFn(1)), the
	// formula's sheet's own scope first; null when the name holds none. It sees no LET or LAMBDA names of the call.
	private namedLambda(name: string, state: PluginState): Lambda | CellError | null {
		const graph = this.dependencyGraph
		const named = graph.namedExpressions.nearestNamedExpression(name, state.formulaAddress.sheet)

		if (named === undefined) return null

		const vertex = graph.addressMapping.getCell(named.address) as { getFormula?: (service: unknown) => PluginAst } | undefined
		const formula = typeof vertex?.getFormula === "function" ? unwrap(vertex.getFormula(graph.lazilyTransformingAstService)) : null

		if (formula === null || !isCall(formula, "LAMBDA")) return null

		return within(null, () => this.closure(formula, vertex as object))
	}

	// Whether a call of `lambda` with `values` calculates without a volatile function: its calculation, the names it
	// was written among and the LAMBDAs it is given reach none.
	private pure(lambda: Lambda, values: readonly Bound[], state: PluginState): boolean {
		return this.pureLambda(lambda, state) && values.every(value => !(value instanceof Lambda) || this.pureLambda(value, state))
	}

	private pureLambda(lambda: Lambda, state: PluginState): boolean {
		const known = pureLambdas.get(lambda)

		if (known !== undefined) return known

		let pure = (lambda.eta === null || !volatileFunction(lambda.eta)) && !this.reachesVolatile(lambda.body, state, new Set())

		for (let at = lambda.scope; at !== null && pure; at = at.parent)
			if (at.value instanceof Lambda) pure = this.pureLambda(at.value, state)

		pureLambdas.set(lambda, pure)

		return pure
	}

	// Whether a syntax tree calls a volatile function, itself or through a defined name it reads (a named LAMBDA, a
	// name standing for OFFSET(...)). `seen`: the names' trees on the way, read once.
	private reachesVolatile(ast: unknown, state: PluginState, seen: Set<object>): boolean {
		if (typeof ast !== "object" || ast === null) return false
		if (Array.isArray(ast)) return ast.some(item => this.reachesVolatile(item, state, seen))

		const node = ast as { readonly type?: unknown; readonly procedureName?: unknown; readonly expressionName?: unknown }

		if (typeof node.type !== "string") return false

		const known = volatileAsts.get(ast)

		if (known !== undefined) return known

		let reaches = typeof node.procedureName === "string" && volatileFunction(node.procedureName.toUpperCase())

		if (!reaches && typeof node.expressionName === "string" && !node.expressionName.toUpperCase().startsWith(PARAMETER)) {
			const graph = this.dependencyGraph
			const named = graph.namedExpressions.nearestNamedExpression(node.expressionName, state.formulaAddress.sheet)
			const vertex =
				named === undefined
					? undefined
					: (graph.addressMapping.getCell(named.address) as { getFormula?: (service: unknown) => PluginAst } | undefined)

			if (vertex !== undefined && !seen.has(vertex)) {
				seen.add(vertex)
				reaches =
					typeof vertex.getFormula === "function" &&
					this.reachesVolatile(vertex.getFormula(graph.lazilyTransformingAstService), state, seen)
			}
		}

		for (const [field, value] of Object.entries(node)) {
			if (reaches) break
			if (field !== "reference" && typeof value === "object") reaches = this.reachesVolatile(value, state, seen)
		}

		volatileAsts.set(ast, reaches)

		return reaches
	}

	// LAMBDA([parameter, ...], calculation) as a value: its parameters must be names (#VALUE! otherwise), an optional one
	// under the name its uses have.
	private closure(call: PluginCall, origin?: object): Lambda | CellError {
		const args = call.args

		if (args.length === 0 || args.length > 254) return valueError()

		const params: string[] = []
		const optional = new Set<string>()

		for (const arg of args.slice(0, -1)) {
			const given = nameOf(arg)

			if (given === null) return valueError()

			const name = given.startsWith(OPTIONAL) ? `${PARAMETER}${given.slice(OPTIONAL.length)}` : given

			if (!name.startsWith(PARAMETER) || params.includes(name)) return valueError()
			if (name !== given) optional.add(name)

			params.push(name)
		}

		const body = args[args.length - 1] as PluginAst

		return new Lambda(params, body, scope, null, origin ?? body, optional.size === 0 ? NO_NAMES : optional)
	}

	// A LAMBDA called with values (OMITTED for an argument left out): #VALUE! for the wrong number of them, #CALC! where
	// it gives a LAMBDA.
	protected apply(lambda: Lambda, values: readonly Bound[], state: PluginState): PluginValue {
		const value = this.applied(lambda, values, state)

		return value instanceof Lambda ? calcError() : value
	}

	// apply, a LAMBDA it gives kept as one.
	private applied(lambda: Lambda, given: readonly Bound[], state: PluginState): PluginValue | Lambda {
		if (!lambda.takes(given.length)) return valueError()

		const values: readonly Bound[] =
			given.length < lambda.params.length
				? lambda.params.map((_, index) => (index < given.length ? (given[index] as Bound) : OMITTED))
				: given

		if (level >= MAX_LEVELS) return numError()
		// The outermost call: driven, so that recursion goes on a stack of its own.
		if (driving === null) return this.drive({ lambda, values, key: null, level: level + 1 }, state)

		const key = nesting >= SUSPEND_AT && this.pure(lambda, values, state) ? callKey(lambda, values) : null

		if (key !== null) {
			const known = driving.results.get(key)?.find(entry => sameCall(entry, lambda, values))

			if (known !== undefined) return known.value

			throw new Suspended({ lambda, values, key, level: level + 1 })
		}

		if (nesting >= SUSPEND_AT) driving.drawn ??= DRAWN_STEPS

		return this.invoke(lambda, values, state)
	}

	// Calculates `first` and every call set aside under it, from the bottom of the stack: a call set aside is
	// calculated before the one it was called from, which is then calculated again, finding its result.
	private drive(first: Pending, state: PluginState): PluginValue | Lambda {
		const own = { results: new Map<string, Known[]>(), suspended: false, steps: LAMBDA_STEPS, drawn: null }
		const pending: Pending[] = [first]
		const before = { nesting, level }

		driving = own

		try {
			for (;;) {
				const top = pending.at(-1) as Pending

				nesting = 0
				level = top.level - 1

				try {
					const value = this.invoke(top.lambda, top.values, state)

					pending.pop()

					if (pending.length === 0) return value
					if (top.key !== null) {
						const entries = own.results.get(top.key)
						const known: Known = { lambda: top.lambda, values: top.values, value }

						if (entries === undefined) own.results.set(top.key, [known])
						else entries.push(known)
					}
				} catch (error) {
					if (!(error instanceof Suspended)) throw error

					// The budget spent, or the call no nearer an end: #NUM!.
					if (own.steps <= 0) return numError()

					own.suspended = true
					pending.push(error.call)
				}
			}
		} finally {
			driving = null
			sampledHashes.clear()
			nesting = before.nesting
			level = before.level
		}
	}

	// A call calculated here, on the JavaScript stack.
	private invoke(lambda: Lambda, values: readonly Bound[], state: PluginState): PluginValue | Lambda {
		let inner = lambda.scope
		let body = lambda.body

		if (lambda.eta !== null) {
			// The function called on names bound to the values.
			const args = values.map((value, index) => {
				const name = `${PARAMETER}\u0001${String(index)}`

				inner = { name, value, parent: inner }

				return nameNode(name)
			})

			body = { type: "FUNCTION_CALL", procedureName: lambda.eta, args } as unknown as PluginAst
		} else
			lambda.params.forEach((name, index) => {
				inner = { name, value: values[index] as Bound, parent: inner }
			})

		depth++
		level++

		try {
			return within(inner, () => this.bound(body, state))
		} finally {
			depth--
			level--
		}
	}

	// The LAMBDA a helper is given last, or the error it gives without one (#CALC!, "BYROW function").
	protected lambdaArgument(ast: PluginAst | undefined, state: PluginState): Lambda | CellError {
		if (ast === undefined) return calcError()

		const value = this.bound(ast, state)

		if (value instanceof Lambda) return value

		return value instanceof CellError ? value : calcError()
	}

	// Notes the whole columns an array about to be bound to a name was computed from, in the names of `outer`.
	private note(value: Bound, ast: PluginAst, state: PluginState, outer = scope): void {
		noteNamedArray(this as unknown as Plugin, value, ast, state, work => within(outer, work))
	}

	// LET(name1, value1, [name2, value2, ...], calculation): each name in scope from the next argument on.
	let(ast: PluginCall, state: PluginState): unknown {
		const args = ast.args

		if (args.length < 3 || args.length % 2 === 0) return valueError()

		let inner = scope

		for (let index = 0; index < args.length - 1; index += 2) {
			const name = nameOf(args[index] as PluginAst)

			if (name === null || !name.startsWith(PARAMETER)) return valueError()

			const given = args[index + 1] as PluginAst
			const outer = inner
			const bind = (): PluginValue | Lambda => within(outer, () => this.bound(given, state))
			const value = boundForPlace(args, index) ? placeOnly(given, bind) : bind()

			this.note(value, given, state, outer)

			inner = { name, value, parent: inner }
		}

		return this.given(
			ast,
			within(inner, () => this.bound(args[args.length - 1] as PluginAst, state)),
			state
		)
	}

	// The result of a LET or a LAMBDA call: where it is an ordinary formula's value, a reference to more than one cell read
	// as such a formula reads one alone (its cell in the formula's row or column), and an array as its first value.
	private given(ast: PluginCall, value: PluginValue | Lambda, state: PluginState): PluginValue | Lambda {
		if (!(value instanceof SimpleRangeValue) || (value.width() === 1 && value.height() === 1)) return value
		if (cellValue(ast, state) !== true) return value
		if (value.range === undefined) return value.data[0]?.[0] ?? EmptyValue

		const name = `${PARAMETER}\u0001`
		const read = { type: "FUNCTION_CALL", procedureName: INTERSECT_FUNCTION, args: [nameNode(name)] } as unknown as PluginAst

		return within({ name, value, parent: null }, () => this.evaluateAst(read, state))
	}

	// A LAMBDA not called: itself, which reads as #CALC! ("LAMBDA function") but where a LAMBDA is taken (install).
	lambda(ast: PluginCall): unknown {
		return this.closure(ast)
	}

	// FILEN.CALL(lambda, value1, ...): the LAMBDA called with the values; an empty argument is omitted.
	call(ast: PluginCall, state: PluginState): unknown {
		const [target, ...rest] = ast.args

		if (target === undefined) return valueError()

		const lambda = this.bound(target, state)

		if (!(lambda instanceof Lambda)) return lambda instanceof CellError ? lambda : valueError()

		const values = rest.map(arg => {
			if (arg.type === ("EMPTY" as PluginAst["type"])) return OMITTED

			const value = this.bound(arg, state)

			this.note(value, arg, state)

			return value
		})

		return this.given(ast, this.applied(lambda, values, state), state)
	}

	// ISOMITTED(argument): whether a LAMBDA's parameter was left out of its call.
	isomitted(ast: PluginCall): unknown {
		if (ast.args.length !== 1) return valueError()

		const name = nameOf(ast.args[0] as PluginAst)

		return name !== null && lookup(name) === OMITTED
	}

	// The values of the arrays a helper maps, each evaluated once.
	private arrays(args: readonly PluginAst[], state: PluginState): PluginValue[] | CellError {
		const out: PluginValue[] = []

		for (const arg of args) {
			const value = this.bound(arg, state)

			if (value instanceof Lambda) return valueError()
			if (value instanceof CellError) return value

			out.push(value)
		}

		return out
	}

	// The element at (row, col) of an array: of a reference, a reference to the cell.
	private element(value: PluginValue, row: number, col: number): PluginValue {
		if (!(value instanceof SimpleRangeValue)) return value

		const item = value.data[row]?.[col] ?? EmptyValue
		const range = value.range

		return range === undefined ? item : this.cellAt(range.sheet, range.start.row + row, range.start.col + col, item)
	}

	// The row (column) at `index` of an array: of a reference, a reference to those cells.
	private line(value: PluginValue, index: number, rows: boolean): PluginValue {
		if (!(value instanceof SimpleRangeValue)) return value

		const data = value.data
		const range = value.range

		if (range === undefined) return result(rows ? [[...(data[index] ?? [])]] : data.map(line => [line[index] ?? EmptyValue]))

		const part: PluginRange = rows
			? range.rangeWithSameWidth(range.start.row + index, 1)
			: range.rangeWithSameHeight(range.start.col + index, 1)

		return new SimpleRangeValue(
			rows ? [data[index] ?? []] : data.map(line => [line[index] ?? EmptyValue]),
			part,
			this.dependencyGraph,
			undefined
		)
	}

	// One value a LAMBDA gives for one element: a single value, or #CALC! for an array.
	private single(value: PluginValue): PluginScalar {
		if (!(value instanceof SimpleRangeValue)) return value

		return value.width() === 1 && value.height() === 1 ? (value.data[0]?.[0] ?? EmptyValue) : calcError()
	}

	// MAP(array1, [array2, ...], lambda): the LAMBDA of each position's values; the arrays as large as the largest,
	// a position one lacks #N/A (as Excel's array arithmetic pads).
	map(ast: PluginCall, state: PluginState): unknown {
		const args = ast.args

		if (args.length < 2) return valueError()

		const lambda = this.lambdaArgument(args[args.length - 1], state)

		if (lambda instanceof CellError) return lambda

		const arrays = this.arrays(args.slice(0, -1), state)

		if (arrays instanceof CellError) return arrays
		if (!lambda.takes(arrays.length)) return valueError()

		const sizes = arrays.map(sizeOf)
		const height = Math.max(...sizes.map(size => size[0]))
		const width = Math.max(...sizes.map(size => size[1]))

		if (height * width > MAX_ARRAY_CELLS) return valueError()

		const rows: PluginScalar[][] = []

		for (let row = 0; row < height; row++) {
			const line: PluginScalar[] = []

			for (let col = 0; col < width; col++) {
				const values = arrays.map((array, index) => {
					const [h, w] = sizes[index] as [number, number]

					if (h === 1 && w === 1) return this.element(array, 0, 0)

					return row < h && col < w ? this.element(array, row, col) : naError()
				})

				line.push(this.single(this.apply(lambda, values, state)))
			}

			rows.push(line)
		}

		return result(rows)
	}

	// REDUCE([initial_value], array, lambda(accumulator, value)) and SCAN: the accumulator over the array row by row;
	// without an initial value, the first value starts it.
	private fold(ast: PluginCall, state: PluginState, keep: boolean): unknown {
		const args = ast.args

		if (args.length !== 2 && args.length !== 3) return valueError()

		const lambda = this.lambdaArgument(args[args.length - 1], state)

		if (lambda instanceof CellError) return lambda
		if (!lambda.takes(2)) return valueError()

		const initialAst = args.length === 3 ? args[0] : undefined
		const arrayValue = this.arrays([args[args.length - 2] as PluginAst], state)

		if (arrayValue instanceof CellError) return arrayValue

		const array = arrayValue[0] as PluginValue
		const [height, width] = sizeOf(array)
		let accumulator: PluginValue | Lambda | undefined =
			initialAst === undefined || initialAst.type === ("EMPTY" as PluginAst["type"]) ? undefined : this.bound(initialAst, state)

		if (accumulator instanceof Lambda) return valueError()

		const rows: PluginScalar[][] = []

		for (let row = 0; row < height; row++) {
			const line: PluginScalar[] = []

			for (let col = 0; col < width; col++) {
				const value = this.element(array, row, col)

				accumulator = accumulator === undefined ? value : this.apply(lambda, [accumulator, value], state)

				if (keep) line.push(this.single(accumulator))
			}

			if (keep) rows.push(line)
		}

		if (keep) return result(rows)

		return accumulator === undefined ? 0 : accumulator
	}

	reduce(ast: PluginCall, state: PluginState): unknown {
		return this.fold(ast, state, false)
	}

	scan(ast: PluginCall, state: PluginState): unknown {
		return this.fold(ast, state, true)
	}

	// BYROW(array, lambda(row)) and BYCOL: one value per row (column); an array from the LAMBDA is #CALC!.
	private by(ast: PluginCall, state: PluginState, rows: boolean): unknown {
		const args = ast.args

		if (args.length === 1) return calcError()
		if (args.length !== 2) return valueError()

		const lambda = this.lambdaArgument(args[1], state)

		if (lambda instanceof CellError) return lambda
		if (!lambda.takes(1)) return valueError()

		const arrayValue = this.arrays([args[0] as PluginAst], state)

		if (arrayValue instanceof CellError) return arrayValue

		const array = arrayValue[0] as PluginValue

		this.note(array, args[0] as PluginAst, state)

		const [height, width] = sizeOf(array)
		const out: PluginScalar[] = []

		for (let index = 0; index < (rows ? height : width); index++) {
			const value = this.line(array, index, rows)

			noteNamedPart(value, array)
			out.push(this.single(this.apply(lambda, [value], state)))
		}

		return result(rows ? out.map(value => [value]) : [out])
	}

	byrow(ast: PluginCall, state: PluginState): unknown {
		return this.by(ast, state, true)
	}

	bycol(ast: PluginCall, state: PluginState): unknown {
		return this.by(ast, state, false)
	}

	// MAKEARRAY(rows, cols, lambda(row, col)): the LAMBDA of each 1-based position; rows or cols below 1 or not a
	// number is #VALUE!.
	makearray(ast: PluginCall, state: PluginState): unknown {
		const args = ast.args

		if (args.length !== 3) return valueError()

		const lambda = this.lambdaArgument(args[2], state)

		if (lambda instanceof CellError) return lambda
		if (!lambda.takes(2)) return valueError()

		const counts: number[] = []

		for (const arg of args.slice(0, 2)) {
			const value = this.evaluateAst(arg as PluginAst, state)

			if (value instanceof SimpleRangeValue) return valueError()
			if (value instanceof CellError) return value
			if (typeof value === "string" || typeof value === "boolean" || value === EmptyValue) return valueError()

			const number = this.numberOf(value)

			if (number instanceof CellError) return number

			const count = Math.trunc(number)

			if (!(count >= 1)) return valueError()

			counts.push(count)
		}

		const [height = 1, width = 1] = counts

		if (height * width > MAX_ARRAY_CELLS) return valueError()

		const rows: PluginScalar[][] = []

		for (let row = 1; row <= height; row++) {
			const line: PluginScalar[] = []

			for (let col = 1; col <= width; col++) line.push(this.single(this.apply(lambda, [row, col], state)))

			rows.push(line)
		}

		return result(rows)
	}
}
