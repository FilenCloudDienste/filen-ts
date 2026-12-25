import {
	CellError,
	EmptyValue,
	FunctionArgumentType,
	HyperFormula,
	SimpleRangeValue,
	type FunctionArgument,
	type FunctionMetadata,
	type ImplementedFunctions,
	type SimpleCellAddress
} from "hyperformula"
import { INDEX_REFERENCE_FUNCTION, INTERSECT_FUNCTION } from "../../functions/engineNames"
import { lineNumbers } from "./blankTails"
import { cellRange, makesReference, placeOnly, recordRead, recordSheetReader, sheetPosition, shownFormulaAt } from "./indirect"
import { MAX_COLUMNS, MAX_ROWS } from "../../model/model"
import { columnName } from "../../refs/cellRef"
import { MAX_ARRAY_CELLS, sheetNameNeedsQuotes } from "../../refs/formulaRefs"
import {
	madeArray,
	naError,
	nameExpression,
	referenceArea,
	refError,
	SheetFunctionPlugin,
	unwrap,
	valueError,
	wholeSize,
	type NameHost,
	type PluginAst,
	type PluginCall,
	type PluginRange,
	type PluginScalar,
	type PluginState,
	type PluginValue,
	type RawEvaluation
} from "./plugin"

// A reference's rows and columns as Excel counts them: a whole column has the grid's every row and its every column,
// wherever the engine ends reading it (formula/wholeRanges.ts).
function heightOf(value: SimpleRangeValue): number {
	return wholeSize(value)?.rows ?? value.height()
}

function widthOf(value: SimpleRangeValue): number {
	return wholeSize(value)?.cols ?? value.width()
}

// INDEX's row_num, column_num and area_num, read after its array (INDEX_REFERENCE_FUNCTION reads that itself).
const INDEX_NUMBERS: FunctionArgument[] = [
	{ argumentType: FunctionArgumentType.NUMBER, optionalArg: true },
	{ argumentType: FunctionArgumentType.NUMBER, optionalArg: true },
	{ argumentType: FunctionArgumentType.NUMBER, optionalArg: true }
]
const INDEX_REFERENCE: FunctionMetadata = {
	method: "indexReference",
	parameters: [{ argumentType: FunctionArgumentType.ANY }, ...INDEX_NUMBERS]
}
const INDEX_REFERENCE_NUMBERS: FunctionMetadata = { method: "indexReference", parameters: INDEX_NUMBERS }

const POSITIONS: ReadonlySet<string> = new Set(["ROW", "COLUMN"])

// The ROW or COLUMN call whose first number alone is wanted (firstNumber).
let first: PluginAst | null = null

// Runs work calculating the ROW or COLUMN call `call` for the number of its reference's first row (column), not lifted
// over the rest: a formula typed so is no dynamic array for it (blankTails.ts lineNumbers). What its reference is made
// from is calculated as ever, arrays among it.
function firstNumber<T>(call: PluginAst, work: () => T): T {
	const previous = first

	first = call

	try {
		return work()
	} finally {
		first = previous
	}
}

// A formula's vertex in the engine's graph, its address read with its lazily moved syntax.
export type FormulaVertex = NonNullable<PluginState["formulaVertex"]>

interface Crossings {
	// Each formula with the range's sheet (the engine's id), null for ranges of several.
	readonly formulas: Map<FormulaVertex, number | null>
	// How many were held after those the engine let go of were last dropped.
	kept: number
}

// By engine (its dependency graph), the formulas reading one cell of a range of another sheet by their own row or column
// (INTERSECT_FUNCTION): rows or columns moved on either sheet put them beside another cell, which the engine does not
// see. On one sheet the formula, the range and the cell move together.
const crossings = new WeakMap<object, Crossings>()

function recordCrossing(graph: NameHost["dependencyGraph"], vertex: FormulaVertex, sheet: number): void {
	let known = crossings.get(graph)

	if (known === undefined) {
		known = { formulas: new Map(), kept: 512 }
		crossings.set(graph, known)
	}

	const { formulas } = known
	const before = formulas.get(vertex)

	if (before === sheet || before === null) return

	formulas.set(vertex, before === undefined ? sheet : null)

	if (formulas.size <= 2 * known.kept) return

	for (const held of formulas.keys()) if (!graph.graph.hasNode(held)) formulas.delete(held)

	known.kept = Math.max(512, formulas.size)
}

// The formulas an engine holds that read one cell of a range of another sheet by their own row or column, with the
// range's sheet (null: ranges of several).
export function crossingFormulas(graph: object): ReadonlyMap<FormulaVertex, number | null> {
	return crossings.get(graph)?.formulas ?? new Map()
}

// References as Excel reads them where the engine differs.
export class ReferenceFunctions extends SheetFunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		[INTERSECT_FUNCTION]: { method: "intersect", parameters: [{ argumentType: FunctionArgumentType.ANY }] },
		INDEX: { method: "index", parameters: [{ argumentType: FunctionArgumentType.RANGE }, ...INDEX_NUMBERS] },
		[INDEX_REFERENCE_FUNCTION]: INDEX_REFERENCE,
		ADDRESS: {
			method: "address",
			parameters: [
				{ argumentType: FunctionArgumentType.NUMBER },
				{ argumentType: FunctionArgumentType.NUMBER },
				{ argumentType: FunctionArgumentType.NUMBER, defaultValue: 1, emptyAsDefault: true },
				{ argumentType: FunctionArgumentType.BOOLEAN, defaultValue: true, emptyAsDefault: true },
				{ argumentType: FunctionArgumentType.STRING, optionalArg: true }
			]
		},
		// The reference is no dependency: only whether it is one is read (a function giving one is calculated).
		ISREF: {
			method: "isref",
			parameters: [{ argumentType: FunctionArgumentType.ANY }],
			doesNotNeedArgumentsToBeComputed: true,
			vectorizationForbidden: true
		},
		HYPERLINK: {
			method: "hyperlink",
			parameters: [{ argumentType: FunctionArgumentType.STRING }, { argumentType: FunctionArgumentType.SCALAR, optionalArg: true }]
		},
		// The reference is no dependency (its own cell is no circle, as in Excel): the cell it names is a read
		// (indirect.ts), so a change there calculates it again.
		FORMULATEXT: {
			method: "formulatext",
			parameters: [{ argumentType: FunctionArgumentType.NOERROR }],
			doesNotNeedArgumentsToBeComputed: true,
			isDependentOnSheetStructureChange: true,
			vectorizationForbidden: true
		}
	}

	// FORMULATEXT(reference) (support.microsoft.com "FORMULATEXT function"): the formula of the reference's top-left
	// cell as the formula bar shows it, #N/A for a cell without one. The engine's own gave its rewritten text
	// (FILEN.* calls, INDEX wrappers, _xlpm. names). A function giving a reference (INDIRECT, OFFSET) is followed.
	formulatext(ast: PluginCall, state: PluginState): unknown {
		const at = (address: SimpleCellAddress): string | CellError => {
			recordRead(state.formulaAddress, {
				sheet: address.sheet,
				startRow: address.row,
				startCol: address.col,
				endRow: address.row,
				endCol: address.col
			})

			return shownFormulaAt(address) ?? naError()
		}

		const given = ast.args.length === 1 ? ast.args[0] : undefined
		const arg = given === undefined ? undefined : unwrap(given)

		if (arg?.type === ("FUNCTION_CALL" as PluginAst["type"])) {
			const area = this.referenceArea(arg, state)

			if (area instanceof CellError) return area

			return area === null ? naError() : at({ sheet: area.sheet, row: area.startRow, col: area.startCol })
		}

		return this.runFunctionWithReferenceArgument(ast.args, state, this.metadata("FORMULATEXT"), naError, at)
	}

	// ISREF(value) (support.microsoft.com "IS functions"): TRUE for a reference (a cell, a range, a defined name for
	// one, or a function giving one: OFFSET, INDIRECT, INDEX, or IF, IFS, CHOOSE, SWITCH and XLOOKUP choosing one), FALSE
	// for anything else, an error among them (INDIRECT of a sheet that does not exist). The engine's own was TRUE for
	// #REF! alone.
	isref(ast: PluginCall, state: PluginState): unknown {
		if (ast.args.length !== 1) return naError()

		const [given] = ast.args

		if (given === undefined) return naError()

		const arg = unwrap(given) as PluginAst & { readonly procedureName?: string }

		// (A reference to a sheet the workbook lacks never reaches the engine: formulaEngine.ts keeps the file's result.)
		if (REFERENCES.has(arg.type)) return true
		if (arg.type !== ("FUNCTION_CALL" as PluginAst["type"]) && arg.type !== ("NAMED_EXPRESSION" as PluginAst["type"])) return false

		const area = this.referenceArea(arg, state)

		return area !== null && !(area instanceof CellError)
	}

	// A range where one value is wanted: its cell in the formula's row (a column of cells) or column (a row of cells),
	// or in both (a block); #VALUE! when the formula's row or column misses it. The engine does this only on the
	// formula's own sheet; Excel on any.
	intersect(ast: PluginCall, state: PluginState): unknown {
		const [arg] = ast.args

		if (arg === undefined) return naError()

		const call = unwrap(arg)
		const value = POSITIONS.has((call as unknown as PluginCall).procedureName)
			? firstNumber(call, () => this.evaluateAst(arg, state))
			: this.evaluateAst(arg, state)

		if (!(value instanceof SimpleRangeValue)) return value

		const range = value.range

		if (range === undefined) return value.data[0]?.[0] ?? valueError()

		const { sheet, row, col } = state.formulaAddress

		if (range.sheet !== sheet && sheet >= 0 && state.formulaVertex !== undefined)
			recordCrossing(this.dependencyGraph as unknown as NameHost["dependencyGraph"], state.formulaVertex, range.sheet)

		const height = heightOf(value)
		const width = widthOf(value)
		const rowOffset = height === 1 ? 0 : row - range.start.row
		const colOffset = width === 1 ? 0 : col - range.start.col

		if (rowOffset < 0 || rowOffset >= height || colOffset < 0 || colOffset >= width) return valueError()

		// The one cell, read alone: the range's values are not gathered (a whole column is a million).
		return this.cellOf(range, rowOffset, colOffset)
	}

	// The value of the cell `row` and `col` into a reference, which the engine has calculated by now (the formula
	// depends on its every cell).
	private cellOf(range: PluginRange, row: number, col: number): PluginScalar {
		return this.dependencyGraph.getScalarValue({ sheet: range.sheet, row: range.start.row + row, col: range.start.col + col })
	}

	// The cell `row` and `col` into a reference, as a reference.
	private cellReference(range: PluginRange, row: number, col: number): PluginValue {
		const cell = cellRange({
			sheet: range.sheet,
			startRow: range.start.row + row,
			startCol: range.start.col + col,
			endRow: range.start.row + row,
			endCol: range.start.col + col
		})

		return cell === null ? refError() : SimpleRangeValue.onlyRange(cell, this.dependencyGraph)
	}

	// INDEX(array, row_num, [column_num], [area_num]) (support.microsoft.com "INDEX function"): over one row or
	// column a single number counts along it; 0 (or nothing) for the row or column gives the whole column or row; a
	// number outside the array is #REF!. The engine knew neither the single number along a row nor 0. Only the one
	// area a reference here can have is 1.
	index(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(ast.args, state, this.metadata("INDEX"), this.pick(false))
	}

	// INDEX at an end of a range (A1:INDEX(A:A,3)): the reference it gives, a single cell's too; #VALUE! for a cell of
	// an array.
	indexReference(ast: PluginCall, state: PluginState): unknown {
		const [first, ...rest] = ast.args

		if (first === undefined) return valueError()

		// The reference as it is: a one-cell one the engine would read out as its value.
		const array = this.referenceOf(first, state)

		if (!(array instanceof SimpleRangeValue)) return array

		const pick = this.pick(true)

		return this.runFunction(rest, state, INDEX_REFERENCE_NUMBERS, (row?: number, col?: number, area?: number) =>
			pick(array, row, col, area)
		)
	}

	// A reference argument as a reference, a one-cell one's too (written, or a defined name's); #VALUE! for none.
	private referenceOf(ast: PluginAst, state: PluginState): SimpleRangeValue | CellError {
		const named = nameExpression(this as unknown as NameHost, ast, state.formulaAddress.sheet)
		const node = (named?.expression ?? unwrap(ast)) as PluginAst & {
			reference?: { toSimpleCellAddress(base: SimpleCellAddress): SimpleCellAddress }
		}

		if (node.type === ("CELL_REFERENCE" as PluginAst["type"]) && node.reference !== undefined) {
			const at = node.reference.toSimpleCellAddress(state.formulaAddress)
			const cell = cellRange({ sheet: at.sheet, startRow: at.row, startCol: at.col, endRow: at.row, endCol: at.col })

			return at.row < 0 || at.col < 0 || cell === null ? refError() : SimpleRangeValue.onlyRange(cell, this.dependencyGraph)
		}

		const interpreter = this.interpreter as unknown as RawEvaluation
		const given = interpreter.evaluateAstWithoutPostprocessing(unwrap(ast), state)
		// A name's value is one cell's alone, no longer the reference.
		const value =
			named === null || given instanceof SimpleRangeValue ? given : interpreter.evaluateAstWithoutPostprocessing(node, state)

		if (value instanceof CellError) return value

		return value instanceof SimpleRangeValue && value.range !== undefined ? value : valueError()
	}

	// INDEX's choice of the array's cells, rows or columns; `reference`: a cell as a reference.
	private pick(
		reference: boolean
	): (array: SimpleRangeValue, rowArg: number | undefined, colArg: number | undefined, area: number | undefined) => PluginValue {
		return (array, rowArg, colArg, area) => {
			if (area !== undefined && Math.trunc(area) !== 1) return area < 1 ? valueError() : refError()

			const range = array.range
			const height = heightOf(array)
			const width = widthOf(array)
			// One cell of the array, a reference's read alone (or, as a reference, that cell).
			const at = (row: number, col: number): PluginValue | undefined =>
				range === undefined
					? reference
						? valueError()
						: array.data[row]?.[col]
					: reference
						? this.cellReference(range, row, col)
						: this.cellOf(range, row, col)
			let row = Math.trunc(rowArg ?? 0)
			let col = Math.trunc(colArg ?? 0)

			if (colArg === undefined && height === 1 && width > 1) {
				col = row
				row = 0
			} else if (colArg === undefined && width === 1) col = 1

			if (row < 0 || col < 0) return valueError()
			if (row > height || col > width) return refError()

			if (row > 0 && col > 0) return at(row - 1, col - 1) ?? refError()
			if (row === 0 && col === 0) return array
			if (height === 1 && row === 0 && col > 0) return at(0, col - 1) ?? refError()
			if (width === 1 && col === 0 && row > 0) return at(row - 1, 0) ?? refError()

			if (range !== undefined) {
				const part =
					row === 0
						? range.rangeWithSameHeight(range.start.col + col - 1, 1)
						: range.rangeWithSameWidth(range.start.row + row - 1, 1)

				return SimpleRangeValue.onlyRange(part, this.dependencyGraph)
			}

			const data = array.data

			return SimpleRangeValue.onlyValues(row === 0 ? data.map(line => [line[col - 1] ?? EmptyValue]) : [data[row - 1] ?? []])
		}
	}

	// ADDRESS(row_num, column_num, [abs_num], [a1], [sheet_text]) (support.microsoft.com "ADDRESS function"): abs_num 1
	// absolute (also when left empty), 2 absolute row, 3 absolute column, 4 relative; R1C1 style when a1 is FALSE (A1
	// when left empty). A sheet name that needs them is quoted ('EXCEL SHEET'!R2C3), which the engine's own did not do.
	address(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(
			ast.args,
			state,
			this.metadata("ADDRESS"),
			(rowArg: number, colArg: number, absArg: number, a1: boolean, sheet: string | undefined) => {
				const row = Math.trunc(rowArg)
				const col = Math.trunc(colArg)
				const abs = Math.trunc(absArg)

				if (row < 1 || row > MAX_ROWS || col < 1 || col > MAX_COLUMNS || abs < 1 || abs > 4) return valueError()

				const rowAbs = abs === 1 || abs === 2
				const colAbs = abs === 1 || abs === 3
				const cell = a1
					? `${colAbs ? "$" : ""}${columnName(col - 1)}${rowAbs ? "$" : ""}${String(row)}`
					: `R${rowAbs ? String(row) : `[${String(row)}]`}C${colAbs ? String(col) : `[${String(col)}]`}`

				if (sheet === undefined) return cell

				return `${sheet !== "" && sheetNameNeedsQuotes(sheet) ? `'${sheet.replaceAll("'", "''")}'` : sheet}!${cell}`
			}
		)
	}

	// HYPERLINK(link_location, [friendly_name]): the friendly name as it is (a number stays one, an empty cell is 0),
	// else the link (support.microsoft.com "HYPERLINK function"). The engine made every result text. The link is kept
	// where the engine keeps it for the cell.
	hyperlink(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(ast.args, state, this.metadata("HYPERLINK"), (url: string, label: PluginScalar | undefined) => {
			;(ast as { hyperlink?: string }).hyperlink = url

			if (label instanceof CellError) return label

			return label === undefined ? url : label === EmptyValue ? 0 : label
		})
	}
}

// The functions that read their argument as a reference, not as a value (the engine's doesNotNeedArgumentsToBeComputed:
// what the reference holds is no dependency of theirs).
const REFERENCE_READERS = ["ROW", "COLUMN", "ROWS", "COLUMNS", "ISFORMULA", "ISREF", "FORMULATEXT", "SHEET", "SHEETS", "CELL"] as const

// Those reading the cell itself, or its sheet.
const CELL_READERS: ReadonlySet<string> = new Set(["ISFORMULA", "FORMULATEXT", "SHEET", "SHEETS"])

type ReaderMethod = (this: NameHost, ast: PluginCall, state: PluginState) => unknown

const REFERENCES: ReadonlySet<string> = new Set(["CELL_REFERENCE", "CELL_RANGE", "COLUMN_RANGE", "ROW_RANGE"])

// Joins the formula calculated with `state` to the defined name's vertex whose expression it reads in the name's place, so
// that it is calculated again as the name is; false for a formula calculated in no cell.
export function joinToName(host: NameHost, vertex: object, state: PluginState): boolean {
	const graph = host.dependencyGraph.graph
	const formula = state.formulaVertex

	if (formula === undefined || !graph.hasNode(vertex) || !graph.hasNode(formula)) return false

	graph.addEdge(vertex, formula)

	return true
}

// The functions giving one of their arguments, a reference followed to its syntax: their value is read only as far as
// the sheet's cells reach (formula/wholeRanges.ts), down to a single cell's value.
export const CHOOSING: ReadonlySet<string> = new Set(["IF", "IFS", "CHOOSE", "SWITCH", "XLOOKUP"])
// LET gives what its result name is bound to the same way.
const FOLLOWED: ReadonlySet<string> = new Set([...CHOOSING, "LET"])

// ROWS or COLUMNS of a function's result or a LET or LAMBDA name: a reference's as Excel counts them (IF(TRUE,A:A) has
// the grid's every row, as A:A written alone), an array's own, an error as it is, 1 for one value.
function sizeOf(host: object, call: PluginAst, state: PluginState, counted: "rows" | "cols"): number | CellError {
	const seen: { value?: PluginValue } = {}
	let value: PluginValue | undefined

	if (makesReference(call) || FOLLOWED.has((call as unknown as PluginCall).procedureName)) {
		const area = placeOnly(call, () => referenceArea(host, call, state, seen))

		if (area instanceof CellError) return area
		if (area !== null) return counted === "rows" ? area.endRow - area.startRow + 1 : area.endCol - area.startCol + 1

		value = seen.value
	}

	// A name's unwrapped: evaluateAst gives the value of an empty whole column, read as its one cell, no longer the
	// reference.
	value ??=
		call.type === ("NAMED_EXPRESSION" as PluginAst["type"])
			? (host as { readonly interpreter: RawEvaluation }).interpreter.evaluateAstWithoutPostprocessing(call, state)
			: (host as { evaluateAst(ast: PluginAst, state: PluginState): PluginValue }).evaluateAst(call, state)

	if (value instanceof SimpleRangeValue) return counted === "rows" ? heightOf(value) : widthOf(value)

	return value instanceof CellError ? value : 1
}

// ROW or COLUMN of the reference a function's result or a LET or LAMBDA name is: its first row's (column's) number, all
// of them where arrays are evaluated (`all`); an error as it is, #VALUE! for a function's result that is no reference. Undefined
// where the engine's own answers: for a name that is none, and all the rows of one (blankTails.ts positions).
function numbersOf(
	host: object,
	ast: PluginAst,
	state: PluginState,
	rows: boolean,
	all: boolean
): number | SimpleRangeValue | CellError | undefined {
	const area = placeOnly(ast, () => referenceArea(host, ast, state))
	const named = ast.type === ("NAMED_EXPRESSION" as PluginAst["type"])

	if (area === null || area instanceof CellError) return named ? undefined : (area ?? valueError())

	const start = rows ? area.startRow : area.startCol
	const count = (rows ? area.endRow : area.endCol) - start + 1

	if (!all || count === 1) return start + 1
	if (named) return undefined
	if (!madeArray()) return valueError()

	return lineNumbers(start, count, rows, MAX_ARRAY_CELLS)
}

let readersInstalled = false

// Makes the functions that read their argument as a reference read a defined name given to them as its expression
// written in its place, as Excel does (ROWS(Data) is the rows of Data's reference, ROW(Data) its first row). The
// engine read the name's value instead: one not calculated yet (nothing orders a name before what reads it so), and
// none of them takes a value where a reference is wanted. A name whose expression is no plain reference
// (OFFSET(…,COUNTA(A:A))) is calculated in place, and the formula joined to the name, so that it is calculated again
// when what the expression reads changes, as the expression written in it would be (its calls' inputs are its
// dependencies). Once, after the app's own functions are registered.
// `follow`: reads the cell the name gives, by which what reads it follows the name to another cell (lambda.ts nameMoved).
export function installNamedReferenceArguments(follow: (plugin: object, vertex: object) => void): void {
	if (readersInstalled) return

	readersInstalled = true

	for (const name of REFERENCE_READERS) {
		const plugin = HyperFormula.getFunctionPlugin(name)
		const method = plugin?.implementedFunctions[name]?.method

		if (plugin === undefined || method === undefined) continue

		const prototype = plugin.prototype as unknown as Record<string, ReaderMethod | undefined>
		const run = prototype[method]

		if (run === undefined) continue

		prototype[method] = function (ast, state) {
			const all = state.arraysFlag && (ast as unknown as PluginAst) !== first
			let args: PluginAst[] | null = null

			ast.args.forEach((arg, index) => {
				const named =
					arg.type === ("PARENTHESES" as PluginAst["type"]) || arg.type === ("NAMED_EXPRESSION" as PluginAst["type"])
						? nameExpression(this, arg, state.formulaAddress.sheet)
						: null

				if (named === null) return

				if (!REFERENCES.has(named.expression.type) && joinToName(this, named.vertex, state)) follow(this, named.vertex)

				args ??= [...ast.args]
				args[index] = named.expression
			})

			const read = args === null ? ast : { ...ast, args }
			const counted = name === "ROWS" ? "rows" : name === "COLUMNS" ? "cols" : undefined
			const given = read.args.length === 1 ? unwrap(read.args[0] as PluginAst) : undefined
			const called = given?.type === ("FUNCTION_CALL" as PluginAst["type"])
			const followed = called || given?.type === ("NAMED_EXPRESSION" as PluginAst["type"])

			if (given !== undefined && followed && counted !== undefined) return sizeOf(this, given, state, counted)

			if (given !== undefined && followed && (name === "ROW" || name === "COLUMN")) {
				const numbers = numbersOf(this, given, state, name === "ROW", all)

				if (numbers !== undefined) return numbers
			}

			// The cell a LET or LAMBDA name or a function's result refers to, as it would be written in its place. The reference
			// is no dependency: ISFORMULA's cell is a read, as FORMULATEXT's, so a formula typed there calculates it again.
			if (given !== undefined && CELL_READERS.has(name) && (followed || name === "ISFORMULA")) {
				const area = placeOnly(given, () => referenceArea(this, given, state))

				if (area !== null && !(area instanceof CellError)) {
					const address = { sheet: area.sheet, row: area.startRow, col: area.startCol }

					if (name === "ISFORMULA") recordRead(state.formulaAddress, { ...area, endRow: area.startRow, endCol: area.startCol })

					const cell = { type: "CELL_REFERENCE", reference: { toSimpleCellAddress: () => address } } as unknown as PluginAst

					return run.call(this, { ...ast, args: [cell] }, state)
				}
			}

			return given !== undefined && name === "ISREF"
				? placeOnly(given, () => run.call(this, read, state))
				: run.call(this, read, all === state.arraysFlag ? state : { ...state, arraysFlag: all })
		}
	}
}

let firstNumbersInstalled = false

// Makes MIN of a ROW or COLUMN call alone read the first of its numbers, the least of them: a formula numbering its rows
// (ROW()-MIN(ROW(A2:A9))+1) is no dynamic array for it. Once, over the wraps above.
export function installFirstNumbers(): void {
	if (firstNumbersInstalled) return

	firstNumbersInstalled = true

	const plugin = HyperFormula.getFunctionPlugin("MIN")
	const method = plugin?.implementedFunctions["MIN"]?.method
	const prototype = plugin?.prototype as unknown as Record<string, ReaderMethod | undefined> | undefined
	const run = method === undefined ? undefined : prototype?.[method]

	if (prototype === undefined || method === undefined || run === undefined) return

	prototype[method] = function (ast, state) {
		const call = ast.args.length === 1 ? unwrap(ast.args[0] as PluginAst) : undefined

		return call !== undefined && POSITIONS.has((call as unknown as PluginCall).procedureName)
			? firstNumber(call, () => run.call(this, ast, state))
			: run.call(this, ast, state)
	}
}

let positionsInstalled = false

// Makes SHEET answer a sheet's place among the workbook's sheets (support.microsoft.com "SHEET function"), not the engine's sheet
// id it answered, which a sheet keeps when others are inserted, removed or moved; and records each formula calculating
// SHEET or SHEETS, calculated again when the sheets change (formulaEngine.ts). Once, over the other wraps.
export function installSheetPositions(): void {
	if (positionsInstalled) return

	positionsInstalled = true

	for (const name of ["SHEET", "SHEETS"]) {
		const plugin = HyperFormula.getFunctionPlugin(name)
		const method = plugin?.implementedFunctions[name]?.method

		if (plugin === undefined || method === undefined) continue

		const prototype = plugin.prototype as unknown as Record<string, ((ast: PluginCall, state: PluginState) => unknown) | undefined>
		const run = prototype[method]

		if (run === undefined) continue

		const positioned = name === "SHEET"

		prototype[method] = function (ast, state) {
			const result = run.call(this, ast, state)

			recordSheetReader(state.formulaVertex)

			// Every number SHEET answers is an engine sheet id + 1.
			return positioned && typeof result === "number" ? sheetPosition(result - 1) : result
		}
	}
}
