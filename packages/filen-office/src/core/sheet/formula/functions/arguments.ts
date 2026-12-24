import {
	CellError,
	EmptyValue,
	ErrorType,
	FunctionArgumentType,
	FunctionPlugin,
	HyperFormula,
	SimpleRangeValue,
	type FunctionArgument
} from "hyperformula"
import { lastLineValue, namedTailsByLine, tailsByLine, uniformTail, type Node, type Plugin } from "./blankTails"
import {
	holdsUntold,
	mayHoldUntold,
	naError,
	UNTOLD,
	untold,
	valueError,
	wholeSize,
	type PluginAst,
	type PluginCall,
	type PluginScalar,
	type PluginState
} from "./plugin"

// Arguments Excel truncates to an integer where the engine either takes the fraction (FIND("M",…,3.9) was 8.9) or
// refuses it (EDATE(d,1.9) was #NUM!): truncated before the engine's own bounds apply. Each from its function's page
// on support.microsoft.com ("… is truncated"): CHOOSE's index_num; EDATE's and EOMONTH's months; WEEKDAY's return_type
// (ECMA-376 Part 1 §18.17.7.344); YEARFRAC's basis ("All arguments are truncated to integers"); T.TEST's tails and type; TDIST's
// deg_freedom and tails; the places of DEC2BIN and the other base conversions; BASE's arguments. Where a page is
// silent LibreOffice 7.5 truncates too: MID, REPLACE, FIND, SEARCH and SUBSTITUTE's positions and counts, WEEKNUM's
// return_type, the number DEC2BIN, DEC2OCT and DEC2HEX convert, DECIMAL's radix, DB's period and
// month, CUMIPMT's and CUMPRINC's periods and type, ROMAN's number, and VLOOKUP's and HLOOKUP's index. DB's life takes a
// fraction there. TAKE's and DROP's rows and columns, which it does not have, as EXPAND's and WRAPROWS' here.
const TRUNCATED: Readonly<Record<string, readonly number[]>> = {
	CHOOSE: [0],
	MID: [1, 2],
	REPLACE: [1, 2],
	FIND: [2],
	SEARCH: [2],
	SUBSTITUTE: [3],
	EDATE: [1],
	EOMONTH: [1],
	WEEKDAY: [1],
	WEEKNUM: [1],
	YEARFRAC: [2],
	"T.TEST": [2, 3],
	TDIST: [1, 2],
	DEC2BIN: [0, 1],
	DEC2OCT: [0, 1],
	DEC2HEX: [0, 1],
	BIN2OCT: [1],
	BIN2HEX: [1],
	OCT2BIN: [1],
	OCT2HEX: [1],
	HEX2BIN: [1],
	HEX2OCT: [1],
	BASE: [0, 1, 2],
	DECIMAL: [1],
	DB: [3, 4],
	CUMIPMT: [3, 4, 5],
	CUMPRINC: [3, 4, 5],
	ROMAN: [0],
	VLOOKUP: [2],
	HLOOKUP: [2],
	TAKE: [1, 2],
	DROP: [1, 2]
}

const ADJUST = Symbol("excelArgument")

interface Adjustment {
	// The argument as a number, before truncating it.
	readonly loose: FunctionArgument
	// The error an argument out of the function's bounds gives, where Excel's differs from the engine's #NUM!.
	readonly outOfRange?: ErrorType
}

type Adjustable = FunctionArgument & { [ADJUST]?: Adjustment }
type Coerce = (this: FunctionPlugin, arg: unknown, type: Adjustable, state: unknown) => unknown

const LOOSE_NUMBER: FunctionArgument = { argumentType: FunctionArgumentType.NUMBER }

function adjust(name: string, index: number, outOfRange?: ErrorType): void {
	const plugin = HyperFormula.getFunctionPlugin(name)
	const metadata = plugin?.implementedFunctions[name] ?? plugin?.implementedFunctions[plugin.aliases?.[name] ?? ""]
	const parameter = metadata?.parameters?.[index] as Adjustable | undefined

	if (parameter === undefined) throw new Error(`No argument ${String(index)} of ${name}`)

	parameter[ADJUST] = outOfRange === undefined ? { loose: LOOSE_NUMBER } : { loose: LOOSE_NUMBER, outOfRange }
}

// What the positions past the end of the array `ast` gave hold, lifted over a longer one: a whole column's (row's) empty
// cells the engine leaves unread, or what a computed one gives for them, and #N/A past those. UNTOLD where that cannot be
// told.
function restOf(plugin: FunctionPlugin, ast: PluginAst, state: PluginState): (row: number, col: number) => PluginScalar {
	const reader = plugin as unknown as Plugin
	const value = reader.evaluateAst(ast, state)

	if (!(value instanceof SimpleRangeValue)) return naError

	const height = value.height()
	const width = value.width()

	// One line is repeated over the others.
	const within = (rows: number, cols: number, row: number, col: number): boolean =>
		(height === 1 || row < rows) && (width === 1 || col < cols)

	if (value.range !== undefined) {
		const size = wholeSize(value)

		return size === null ? naError : (row, col) => (within(size.rows, size.cols, row, col) ? EmptyValue : naError())
	}

	const tail = uniformTail(reader, ast, state)

	// That of an array a name holds.
	if (namedTailsByLine(reader, ast as Node, state)) return untold
	// None, or one that differs from line to line.
	if (tail === 0) return tailsByLine(reader, ast as Node, state) ? untold : naError

	const last = tail === null ? undefined : lastLineValue(reader, ast, state)

	if (tail === null || last === undefined) return untold

	const line = last instanceof SimpleRangeValue ? last.data : [[last as PluginScalar]]
	const down = height > 1 && line.length === 1

	return (row, col) =>
		within(height + (down ? tail : 0), width + (down ? 0 : tail), row, col)
			? (line[down || height === 1 ? 0 : row]?.[down && width > 1 ? col : 0] ?? naError())
			: naError()
}

// CHOOSE's index below 1 or past its list is #VALUE! ("CHOOSE function"; the engine's was #NUM!), one position of an
// array of them too. A position an array it was given does not reach (the engine's undefined) is what restOf reads
// there. Any other error, the index's own or the chosen value's, is given as it is.
function installChoose(): void {
	adjust("CHOOSE", 0, ErrorType.VALUE)

	const plugin = HyperFormula.getFunctionPlugin("CHOOSE")
	const method = plugin?.implementedFunctions["CHOOSE"]?.method

	if (plugin === undefined || method === undefined) throw new Error("No CHOOSE")

	const prototype = plugin.prototype as unknown as Record<string, (this: FunctionPlugin, ast: PluginCall, state: PluginState) => unknown>

	prototype[method] = function (ast, state) {
		// By argument, the error standing where it does not reach until the position is known.
		const gaps: (CellError | undefined)[] = []
		const gap = (index: number): CellError => (gaps[index] ??= naError())
		const result = this.runFunction(
			ast.args,
			state,
			this.metadata("CHOOSE"),
			(index?: number, ...values: (PluginScalar | undefined)[]) => {
				if (index === undefined) return gap(0)

				return index > values.length ? valueError() : (values[index - 1] ?? gap(index))
			}
		)

		if (gaps.length === 0 || !(result instanceof SimpleRangeValue)) return result

		const rests = new Map<PluginScalar, ReturnType<typeof restOf>>()

		gaps.forEach((error, index) => {
			const arg = ast.args[index]

			if (error === undefined || arg === undefined) return

			const rest = restOf(this, arg, state)

			// The index of an empty cell is 0; a computed one there is not followed.
			rests.set(
				error,
				index > 0
					? rest
					: (row, col) => {
							const read = rest(row, col)

							return read instanceof CellError ? read : read === EmptyValue ? valueError() : untold()
						}
			)
		})

		result.data.forEach((line, row) => {
			line.forEach((value, col) => {
				const rest = value instanceof CellError ? rests.get(value) : undefined

				if (rest !== undefined) line[col] = rest(row, col)
			})
		})

		return result
	}
}

const READ = Symbol("untoldRead")

// How a function reads an argument, where UNTOLD in it is not simply its result: "unread", one it may leave unread and
// gives as it is where it does not; the others an array it searches, along its "line", its first "column" or first "row".
type Reading = "unread" | "line" | "column" | "row"
type Readable = FunctionArgument & { [READ]?: Reading }

const READINGS: Readonly<Record<string, Readonly<Record<number, Reading>>>> = {
	IF: { 1: "unread", 2: "unread" },
	IFERROR: { 1: "unread" },
	IFNA: { 1: "unread" },
	CHOOSE: { 1: "unread" },
	XLOOKUP: { 1: "line", 3: "unread" },
	XMATCH: { 1: "line" },
	MATCH: { 1: "line" },
	VLOOKUP: { 1: "column" },
	HLOOKUP: { 1: "row" }
}

type Calculate = (
	this: FunctionPlugin,
	state: unknown,
	args: readonly unknown[],
	parameters: readonly (Readable | undefined)[],
	...rest: unknown[]
) => unknown

const REFERENCE_NODES: ReadonlySet<string> = new Set(["CELL_REFERENCE", "CELL_RANGE", "COLUMN_RANGE", "ROW_RANGE"])

function searchesUntold(value: unknown, reading: Reading | undefined): boolean {
	if (reading === undefined || reading === "unread" || !holdsUntold(value)) return false

	const { data } = value as SimpleRangeValue

	return reading === "line" || (reading === "row" ? data[0]?.includes(UNTOLD) === true : data.some(row => row[0] === UNTOLD))
}

// A function given UNTOLD as one of its values gives it on, for that cell of its result alone where it is lifted: the
// functions that read an error (IFERROR, ISERROR, ISNUMBER) would make a value of it. So does a lookup that finds
// nothing where it searched one, and COUNT and COUNTA, which leave errors out or count them.
function installUntold(): void {
	for (const [name, readings] of Object.entries(READINGS)) {
		const plugin = HyperFormula.getFunctionPlugin(name)

		for (const [index, reading] of Object.entries(readings)) {
			const parameter = plugin?.implementedFunctions[name]?.parameters?.[Number(index)] as Readable | undefined

			if (parameter === undefined) throw new Error(`No argument ${index} of ${name}`)

			parameter[READ] = reading
		}
	}

	const prototype = FunctionPlugin.prototype as unknown as { calculateSingleCellOfResultArray: Calculate }
	const calculate = prototype.calculateSingleCellOfResultArray

	prototype.calculateSingleCellOfResultArray = function (state, args, parameters, ...rest) {
		if (!mayHoldUntold()) return calculate.call(this, state, args, parameters, ...rest)

		if (args.some((arg, index) => arg === UNTOLD && parameters[index]?.[READ] !== "unread")) return UNTOLD

		const result = calculate.call(this, state, args, parameters, ...rest)

		return args.some((arg, index) => searchesUntold(arg, parameters[index]?.[READ])) &&
			((result instanceof CellError && result.type === ErrorType.NA) ||
				args.some((arg, index) => arg === result && parameters[index]?.[READ] === "unread"))
			? UNTOLD
			: result
	}

	for (const name of ["COUNT", "COUNTA"]) {
		const plugin = HyperFormula.getFunctionPlugin(name)
		const method = plugin?.implementedFunctions[name]?.method

		if (plugin === undefined || method === undefined) throw new Error(`No ${name}`)

		const counting = plugin.prototype as unknown as Record<string, (this: Plugin, ast: PluginCall, state: PluginState) => unknown>
		const run = counting[method]

		if (run === undefined) throw new Error(`No ${name}`)

		counting[method] = function (ast, state) {
			// References alone hold none.
			if (ast.args.every(arg => REFERENCE_NODES.has(arg.type))) return run.call(this, ast, state)

			// Its arguments may be the first to give one.
			const own = Object.prototype.hasOwnProperty.call(this, "evaluateAst") ? this.evaluateAst : undefined
			const evaluate = this.evaluateAst
			let holds = false

			this.evaluateAst = (node, at) => {
				const value = evaluate.call(this, node, at)

				if (ast.args.includes(node)) holds ||= holdsUntold(value)

				return value
			}

			try {
				const result = run.call(this, ast, state)

				return holds ? UNTOLD : result
			} finally {
				if (own === undefined) Reflect.deleteProperty(this, "evaluateAst")
				else this.evaluateAst = own
			}
		}
	}
}

let installed = false

// Marks the arguments (the engine reads every call's from the same metadata objects, its own functions' and the
// app's) and wraps the engine's coercion, once, after every function is registered.
export function installExcelArguments(): void {
	if (installed) return

	installed = true

	for (const [name, indices] of Object.entries(TRUNCATED)) for (const index of indices) adjust(name, index)

	// ROMAN: 0 is "" and a number out of 0-3999 is #VALUE! ("ROMAN function": "If number is negative, the #VALUE!
	// error value is returned", and the same past 3999; LibreOffice gives "" for 0).
	const roman = HyperFormula.getFunctionPlugin("ROMAN")?.implementedFunctions["ROMAN"]?.parameters?.[0] as Adjustable | undefined

	if (roman === undefined) throw new Error("No argument 0 of ROMAN")

	roman.minValue = 0
	adjust("ROMAN", 0, ErrorType.VALUE)

	installChoose()
	installUntold()

	const life = HyperFormula.getFunctionPlugin("DB")?.implementedFunctions["DB"]?.parameters?.[2]

	if (life === undefined) throw new Error("No argument 2 of DB")

	life.argumentType = FunctionArgumentType.NUMBER

	const prototype = FunctionPlugin.prototype as unknown as { coerceToType: Coerce }
	const coerce = prototype.coerceToType

	prototype.coerceToType = function (arg, type, state) {
		const adjustment = type[ADJUST]

		if (adjustment === undefined) return coerce.call(this, arg, type, state)

		// Most calls pass a whole number: coerced once, as the engine would.
		const direct = coerce.call(this, arg, type, state)

		if (typeof direct === "number" && Number.isInteger(direct)) return direct

		const number = coerce.call(this, arg, adjustment.loose, state)

		if (number === undefined || number instanceof CellError) return number

		const raw = typeof number === "number" ? number : (number as { val: number }).val
		const coerced = coerce.call(this, Math.trunc(raw), type, state)

		return adjustment.outOfRange !== undefined && coerced instanceof CellError && coerced.type === ErrorType.NUM
			? new CellError(adjustment.outOfRange)
			: coerced
	}
}
