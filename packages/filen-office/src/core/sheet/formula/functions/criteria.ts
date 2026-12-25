import {
	CellError,
	EmptyValue,
	ErrorType,
	FunctionArgumentType,
	SimpleRangeValue,
	type FunctionPlugin,
	type ImplementedFunctions
} from "hyperformula"
import { CRITERION_FUNCTION } from "../../functions/engineNames"
import {
	criteriaGroup,
	criteriaPositions,
	criteriaResult,
	criteriaValues,
	keepCriteriaResult,
	type CriteriaGraph,
	type CriteriaGroup,
	type CriteriaRange,
	type Positions
} from "../criteriaCache"
import { recordRead } from "./indirect"
import {
	divError,
	ERROR_TEXT,
	GENERIC_ERRORS,
	genericErrorText,
	rawNumber,
	SheetFunctionPlugin,
	valueError,
	wholeSize,
	type PluginAst,
	type PluginCall,
	type PluginScalar,
	type PluginState
} from "./plugin"

type Helper = FunctionPlugin["arithmeticHelper"]
type Interpreter = ConstructorParameters<typeof FunctionPlugin>[0]
type CriterionLambda = ReturnType<Helper["eqMatcherFunction"]>

// A criterion parsed: its test of a cell's value, and where that is equality alone, what the value equals (text without
// wildcards, a number or a logical value), which an index finds (equalCells below).
interface ParsedCriterion {
	readonly raw: unknown
	readonly lambda: CriterionLambda
	readonly equal?: string | number | boolean | undefined
}

// The engine's criterion parser, shared by COUNTIF(S), SUMIF(S), AVERAGEIF(S), MAXIFS, MINIFS and the D-functions.
interface CriterionBuilder {
	fromCellValue(raw: unknown, helper: Helper): ParsedCriterion | undefined
	readonly trueString: string
	readonly falseString: string
}

const COMPARISON = /^(<=|>=|<>|<|>|=)([\s\S]*)$/
const WILDCARD = /[*?~]/
const ORDER: Readonly<Record<string, (order: number) => boolean>> = {
	">": order => order > 0,
	">=": order => order >= 0,
	"<": order => order < 0,
	"<=": order => order <= 0
}

const ERROR_TEXTS: ReadonlySet<string> = new Set([...Object.values(ERROR_TEXT), ...GENERIC_ERRORS.keys()])

// An error's text as a cell shows it; undefined for an error Excel does not have.
function errorText(error: CellError): string | undefined {
	return genericErrorText(error) ?? ERROR_TEXT[error.type]
}

// Where the engine's criteria differ from Excel's:
// - <, <=, > and >= with text compare it with text cells, without case through the engine's collation, and match
//   no number, boolean, empty cell or error (OpenDocument part 4, 4.11.8 and 6.4.9); wildcards are literal there.
//   The engine gave #VALUE!;
// - the operator is the one the criterion starts with and all after it the operand: "=<18" equals the text "<18" (the
//   engine read every operator character there as the operator, and gave #VALUE!), an operator after the start ("a>b",
//   "x=5") is text (the engine read it wherever it stood), and so is what follows a line break (the engine cut it);
// - an error's text, equal or not, is that error: "<>#N/A" leaves the cells holding it out (the engine compared text
//   alone, so no error was equal);
// - "" is met by empty cells and empty text (the engine: empty cells alone, as "=" is).
function adjustCriteria(builder: CriterionBuilder): void {
	const parse = builder.fromCellValue.bind(builder)

	builder.fromCellValue = (raw, helper) => {
		if (typeof raw === "number" || typeof raw === "boolean") {
			const built = parse(raw, helper)

			return built === undefined ? undefined : { ...built, equal: raw }
		}

		if (typeof raw !== "string") return undefined
		if (raw === "") return { raw, lambda: value => value === EmptyValue || value === "" }

		const [, operator = "=", operand = raw] = COMPARISON.exec(raw) ?? []

		if (operand === "") return parse(raw, helper)

		const number = helper.coerceToMaybeNumber(operand)
		const lower = operand.toLowerCase()
		const logical = lower === builder.trueString ? true : lower === builder.falseString ? false : undefined
		const wanted = (number === undefined ? undefined : rawNumber(number)) ?? logical ?? operand
		const holds = ORDER[operator]

		if (holds !== undefined) {
			if (typeof wanted === "boolean") return undefined
			if (typeof wanted === "number")
				return { raw, lambda: value => typeof value === "number" && holds(helper.floatCmp(value, wanted)) }

			const text = helper as unknown as { stringCmp(left: string, right: string): number }

			return { raw, lambda: value => typeof value === "string" && holds(text.stringCmp(value, wanted)) }
		}

		const error = operand.toUpperCase()
		const isError = ERROR_TEXTS.has(error)
		const equals = isError
			? (value: Parameters<CriterionLambda>[0]) => value instanceof CellError && errorText(value) === error
			: typeof wanted === "string"
				? helper.eqMatcherFunction(wanted)
				: parse(wanted, helper)?.lambda

		if (equals === undefined) return undefined

		if (operator === "<>")
			return { raw, lambda: !isError && typeof wanted === "string" ? helper.neqMatcherFunction(wanted) : value => !equals(value) }

		return { raw, lambda: equals, equal: isError || (typeof wanted === "string" && WILDCARD.test(wanted)) ? undefined : wanted }
	}
}

const adjustedEngines = new WeakSet<object>()

// The engine sets its criterion parser after it builds its plugins: it is adjusted as it is set, once per engine.
function adjustCriteriaOf(interpreter: Interpreter): void {
	if (adjustedEngines.has(interpreter)) return

	adjustedEngines.add(interpreter)

	const target = interpreter as unknown as { criterionBuilder?: CriterionBuilder }

	if (target.criterionBuilder !== undefined) {
		adjustCriteria(target.criterionBuilder)

		return
	}

	Object.defineProperty(target, "criterionBuilder", {
		configurable: true,
		enumerable: true,
		set(builder: CriterionBuilder) {
			adjustCriteria(builder)
			Object.defineProperty(target, "criterionBuilder", { configurable: true, enumerable: true, writable: true, value: builder })
		}
	})
}

// A condition of COUNTIFS and its kind: its range, which operand of the group (criteriaCache.ts) that is, its criterion.
interface Test {
	readonly range: SimpleRangeValue
	readonly operand: number
	readonly criterion: ParsedCriterion
}

// The cell of a range at (row, col) of it.
type Cells = (row: number, col: number) => PluginScalar

// The cells SUMIF or AVERAGEIF reads of a sum_range of another size than its range (CriteriaFunctions.sized).
interface SizedCells {
	readonly area: CriteriaRange
	readonly cells: Cells
	// Whether the formula's own cell is among them: what they give is then that formula's alone.
	readonly own: boolean
	height(): number
	width(): number
}

type Values = SimpleRangeValue | SizedCells

// An error matches cells holding that error (COUNTIF(A:A,#N/A) counts them): its text as the criterion. One Excel does
// not have stays the result.
function criterionOf(criterion: PluginScalar): PluginScalar {
	return criterion instanceof CellError ? (errorText(criterion) ?? criterion) : criterion
}

// A criterion as its parser reads it: an empty cell or none given 0 (criterion below).
function rawCriterion(criterion: PluginScalar): string | boolean | number {
	return typeof criterion === "string" || typeof criterion === "boolean" ? criterion : (rawNumber(criterion) ?? 0)
}

// The cells of an argument, `reads` of them read: the values its group holds in an array, `width` to a row, else its
// range's cells straight from the graph, without the copy its `data` makes at each call (a row array per row); an array
// computed, its data.
function cellsOf(where: Values, graph: CriteriaGraph, group: CriteriaGroup | null, operand: number, width: number, reads: number): Cells {
	const values = group === null ? null : criteriaValues(graph, group, operand, reads)

	if (values !== null) return (row, col) => (values[row * width + col] ?? EmptyValue) as PluginScalar
	if (!(where instanceof SimpleRangeValue)) return where.cells

	const range = where.range

	if (range === undefined) {
		const rows = where.data

		return (row, col) => rows[row]?.[col] ?? EmptyValue
	}

	const { sheet, start } = range

	// As the range's data reads a cell: an array's anchor as #VALUE!.
	return (row, col) => graph.getScalarValue({ sheet, row: start.row + row, col: start.col + col }) as PluginScalar
}

// Calls `visit` with the cell at each of the first `count` positions (every position where they are null) of a range
// `width` wide where the tests hold, until it gives an error. On its own, with no closure over it: V8 compiles this loop,
// which every criterion without an index runs over all its cells, to faster code than within its caller.
function visitMet(
	positions: readonly number[] | null,
	count: number,
	width: number,
	tests: readonly { readonly cells: Cells; readonly lambda: CriterionLambda }[],
	cells: Cells,
	visit: (value: PluginScalar) => CellError | undefined
): CellError | undefined {
	let row = 0
	let col = -1

	for (let index = 0; index < count; index++) {
		if (positions !== null) {
			const at = positions[index] ?? 0

			row = Math.floor(at / width)
			col = at % width
		} else if (++col === width) {
			row++
			col = 0
		}

		let met = true

		for (const test of tests) {
			const value = test.cells(row, col)

			if (!test.lambda(typeof value === "object" && !(value instanceof CellError) ? value.val : value)) {
				met = false

				break
			}
		}

		if (!met) continue

		const error = visit(cells(row, col))

		if (error !== undefined) return error
	}

	return undefined
}

const FLOAT = new Float64Array(1)
const BITS = new BigInt64Array(FLOAT.buffer)

// The numbers the engine's comparison takes for `value`, within its tolerance: a few doubles on either side.
function equalNumbers(value: number, helper: Helper): number[] {
	const out: number[] = []

	for (const step of [1n, -1n]) {
		let near = value

		while (helper.floatCmp(near, value) === 0) {
			if (near !== value || step === 1n) out.push(near)
			// Zero has no neighbour within a relative tolerance.
			if (near === 0) break

			FLOAT[0] = near
			BITS[0] = (BITS[0] ?? 0n) + step
			near = FLOAT[0]
		}
	}

	return out
}

// A criterion, one of each cell of an array of them: an error is one too (criterionOf).
const CRITERION = { argumentType: FunctionArgumentType.SCALAR }

// value_range (or sum_range, …), then criteria_range, criteria pairs.
const IFS_PARAMETERS = [{ argumentType: FunctionArgumentType.RANGE }, { argumentType: FunctionArgumentType.RANGE }, CRITERION]

// The criteria of COUNTIF and its kind, as Excel reads them.
export class CriteriaFunctions extends SheetFunctionPlugin {
	constructor(interpreter: Interpreter) {
		super(interpreter)
		adjustCriteriaOf(interpreter)
	}

	static override implementedFunctions: ImplementedFunctions = {
		[CRITERION_FUNCTION]: {
			method: "criterion",
			parameters: [{ argumentType: FunctionArgumentType.ANY, optionalArg: true }]
		},
		COUNTIF: {
			method: "countif",
			parameters: [{ argumentType: FunctionArgumentType.RANGE }, CRITERION]
		},
		COUNTIFS: {
			method: "countifs",
			parameters: [{ argumentType: FunctionArgumentType.RANGE }, CRITERION],
			repeatLastArgs: 2
		},
		SUMIF: {
			method: "sumif",
			parameters: [
				{ argumentType: FunctionArgumentType.RANGE },
				CRITERION,
				{ argumentType: FunctionArgumentType.RANGE, optionalArg: true }
			]
		},
		SUMIFS: { method: "sumifs", parameters: IFS_PARAMETERS, repeatLastArgs: 2 },
		AVERAGEIF: {
			method: "averageif",
			parameters: [
				{ argumentType: FunctionArgumentType.RANGE },
				CRITERION,
				{ argumentType: FunctionArgumentType.RANGE, optionalArg: true }
			]
		},
		AVERAGEIFS: { method: "averageifs", parameters: IFS_PARAMETERS, repeatLastArgs: 2 },
		MAXIFS: { method: "maxifs", parameters: IFS_PARAMETERS, repeatLastArgs: 2 },
		MINIFS: { method: "minifs", parameters: IFS_PARAMETERS, repeatLastArgs: 2 }
	}

	// The engine's own COUNTIF and its kind keep, on every range they read, a result per criterion that each larger
	// range sharing its top-left cell builds on: a running COUNTIF($A$1:A2,A2) down a column holds n² of them. These
	// read each range's cells in place, and keep the results of the calls over one set of ranges, and the values of
	// ranges read again with an index of them, until a value in them changes (criteriaCache.ts).

	// What an equality criterion finds a cell's value by: text (as the engine compares it) and logical values, or the
	// number a cell holds or its text reads as.
	private readonly textKey = (value: unknown): unknown =>
		typeof value === "string"
			? (this.arithmeticHelper as unknown as { normalizeString(text: string): string }).normalizeString(value)
			: typeof value === "boolean"
				? value
				: undefined

	private readonly numberKey = (value: unknown): unknown => {
		if (typeof value !== "string") return rawNumber(value as PluginScalar)

		const number = value === "" ? undefined : this.arithmeticHelper.coerceToMaybeNumber(value)

		return number === undefined ? undefined : rawNumber(number)
	}

	private get graph(): CriteriaGraph {
		return this.dependencyGraph as unknown as CriteriaGraph
	}

	// The result of a call of `kind` over `values` and the conditions: kept from an earlier call over the same ranges
	// with the same criteria, else calculated (and kept where it is a number). A call whose arguments give an error
	// is calculated, which reports the error in its order.
	private kept(
		kind: string,
		values: Values,
		conditions: readonly (SimpleRangeValue | PluginScalar)[],
		calculate: (group: CriteriaGroup | null) => number | CellError
	): number | CellError {
		const sized = values instanceof SimpleRangeValue ? null : values

		if (sized?.own === true) return calculate(null)

		const height = values.height()
		const width = values.width()
		const ranges: CriteriaRange[] = sized === null ? [] : [sized.area]
		let key = kind

		for (let index = sized === null ? -2 : 0; index < conditions.length; index += 2) {
			const range = index < 0 ? values : conditions[index]
			const given = conditions[index + 1]
			const criterion = given === undefined || given instanceof SimpleRangeValue ? undefined : criterionOf(given)

			if (!(range instanceof SimpleRangeValue) || range.range === undefined) return calculate(null)
			if (sized === null && (range.height() !== height || range.width() !== width)) return calculate(null)

			ranges.push({ sheet: range.range.sheet, top: range.range.start.row, left: range.range.start.col, height, width })

			if (index < 0) continue
			if (criterion === undefined || criterion instanceof CellError) return calculate(null)

			const raw = rawCriterion(criterion)

			key += typeof raw === "string" ? `|s${String(raw.length)}:${raw}` : `|${typeof raw === "boolean" ? "b" : "n"}${String(raw)}`
		}

		const group = criteriaGroup(this.graph, ranges)

		if (group === null) return calculate(null)

		const known = criteriaResult(group, key)

		if (known !== undefined) return known

		const result = calculate(group)

		if (typeof result === "number") keepCriteriaResult(group, key, result)

		return result
	}

	// The conditions (range, criterion pairs) as tests over ranges of `values`' size, or the error they give: ranges of
	// another size #VALUE!, a criterion the engine cannot read #VALUE!.
	private tests(values: Values, conditions: readonly (SimpleRangeValue | PluginScalar)[]): Test[] | CellError {
		const height = values.height()
		const width = values.width()
		const tests: Test[] = []

		for (let index = 0; index < conditions.length; index += 2) {
			const range = conditions[index]
			const given = conditions[index + 1]

			if (!(range instanceof SimpleRangeValue) || given === undefined || given instanceof SimpleRangeValue) return valueError()
			if (values instanceof SimpleRangeValue && (range.height() !== height || range.width() !== width)) return valueError()

			const criterion = criterionOf(given)

			if (criterion instanceof CellError) return criterion

			const builder = this.interpreter.criterionBuilder as unknown as CriterionBuilder
			const built = builder.fromCellValue(rawCriterion(criterion), this.arithmeticHelper)

			if (built === undefined) return valueError()

			tests.push({ range, operand: index / 2 + 1, criterion: built })
		}

		return tests
	}

	// The cells of a test's range its criterion equals, from its group's index; null where every cell is compared.
	private equalCells({ operand, criterion: { equal } }: Test, group: CriteriaGroup): Positions | null {
		if (equal === undefined) return null

		return typeof equal === "number"
			? criteriaPositions(this.graph, group, operand, this.numberKey, equalNumbers(equal, this.arithmeticHelper))
			: criteriaPositions(this.graph, group, operand, this.textKey, [this.textKey(equal)])
	}

	// Calls `visit` with each cell of `values` where every condition's range meets its criterion, row by row, until it
	// gives an error, which is the result; else undefined. The conditions' error first. The cells an index finds for one
	// condition are the only ones the others are compared at; where it is the only one, `count` is given their number
	// and none is visited.
	private matching(
		values: Values,
		conditions: readonly (SimpleRangeValue | PluginScalar)[],
		group: CriteriaGroup | null,
		visit: (value: PluginScalar) => CellError | undefined,
		count?: (cells: number) => void
	): CellError | undefined {
		const tests = this.tests(values, conditions)

		if (tests instanceof CellError) return tests

		let found: Positions | null = null
		let finding: Test | undefined

		if (group !== null) {
			for (const test of tests) {
				const equal = this.equalCells(test, group)

				if (equal !== null && (found === null || equal.count < found.count)) {
					found = equal
					finding = test
				}
			}
		}

		if (found !== null && tests.length === 1 && count !== undefined) {
			count(found.count)

			return undefined
		}

		const width = values.width()
		const reads = found === null ? values.height() * width : found.count
		const bySlot: Cells[] = []
		// Operands of one range share its cells, whose reads count once.
		const operandCells = (range: Values, operand: number): Cells =>
			(bySlot[group?.slots[operand] ?? operand] ??= cellsOf(range, this.graph, group, operand, width, reads))
		const cells = operandCells(values, 0)
		const others = tests
			.filter(test => test !== finding)
			.map(({ range, operand, criterion }) => ({ cells: operandCells(range, operand), lambda: criterion.lambda }))

		return visitMet(found?.positions ?? null, reads, width, others, cells, visit)
	}

	// The number of cells meeting the criteria ("COUNTIF function", "COUNTIFS function").
	private counted(values: SimpleRangeValue, conditions: readonly (SimpleRangeValue | PluginScalar)[]): number | CellError {
		return this.kept("count", values, conditions, group => {
			let count = 0

			return (
				this.matching(
					values,
					conditions,
					group,
					() => {
						count++

						return undefined
					},
					cells => {
						count = cells
					}
				) ?? count
			)
		})
	}

	// The sum of the numbers among the cells meeting the criteria, the first error among them its result ("SUMIF
	// function": text, logical values and empty cells are left out).
	private summed(values: Values, conditions: readonly (SimpleRangeValue | PluginScalar)[]): number | CellError {
		return this.kept("sum", values, conditions, group => {
			let total = 0

			return (
				this.matching(values, conditions, group, value => {
					if (value instanceof CellError) return value

					const number = rawNumber(value)

					if (number !== undefined) total = this.arithmeticHelper.addWithEpsilonRaw(total, number)

					return undefined
				}) ?? total
			)
		})
	}

	// The mean of the numbers among the cells meeting the criteria, #DIV/0! when there are none ("AVERAGEIF function",
	// "AVERAGEIFS function": empty and non-numeric cells are left out).
	private averaged(values: Values, conditions: readonly (SimpleRangeValue | PluginScalar)[]): number | CellError {
		return this.kept("average", values, conditions, group => {
			let total = 0
			let count = 0
			const error = this.matching(values, conditions, group, value => {
				if (value instanceof CellError) return value

				const number = rawNumber(value)

				if (number !== undefined) {
					total += number
					count++
				}

				return undefined
			})

			return error ?? (count === 0 ? divError() : total / count)
		})
	}

	// The largest (smallest) number among the cells meeting the criteria, 0 when there is none ("MAXIFS function",
	// "MINIFS function").
	private extreme(values: SimpleRangeValue, conditions: readonly (SimpleRangeValue | PluginScalar)[], max: boolean): number | CellError {
		return this.kept(max ? "max" : "min", values, conditions, group => {
			let best: number | undefined
			const error = this.matching(values, conditions, group, value => {
				if (value instanceof CellError) return value

				const number = rawNumber(value)

				if (number !== undefined && (best === undefined || (max ? number > best : number < best))) best = number

				return undefined
			})

			return error ?? best ?? 0
		})
	}

	// The cells SUMIF and AVERAGEIF read of their sum_range: from its upper-left cell with `range`'s size (support.microsoft.com
	// "SUMIF function"). One of another size (the text gives most of them one size: refs/formulaRefs.ts resizedSumRanges) is
	// read in place, the cells past those the engine linked recorded as read (indirect.ts); #VALUE! for no reference. Beside
	// a whole column, which the engine reads only as far as its own cells reach, as far as the sum_range's sheet does.
	private sized(range: SimpleRangeValue, values: SimpleRangeValue | undefined, ast: PluginCall, state: PluginState): Values | CellError {
		const arg: PluginAst | undefined = ast.args[2]

		if (values === undefined || arg === undefined) return range
		if (values.height() === range.height() && values.width() === range.width()) return values

		const area = this.referenceArea(arg, state)

		if (area instanceof CellError) return area
		if (area === null) return valueError()

		const graph = this.graph
		const { sheet, startRow, startCol } = area
		const whole = wholeSize(range)
		const rows = whole?.rows ?? range.height()
		const cols = whole?.cols ?? range.width()
		const height = Math.max(range.height(), Math.min(rows, this.dependencyGraph.getSheetHeight(sheet) - startRow))
		const width = Math.max(range.width(), Math.min(cols, this.dependencyGraph.getSheetWidth(sheet) - startCol))
		const own = state.formulaAddress

		recordRead(own, { sheet, startRow, startCol, endRow: startRow + rows - 1, endCol: startCol + cols - 1 })
		// What is recorded does not move with inserted or deleted rows and columns: calculated again at each.
		if (state.formulaVertex !== undefined) this.dependencyGraph.markAsDependentOnStructureChange(state.formulaVertex)

		return {
			area: { sheet, top: startRow, left: startCol, height, width },
			own:
				own.sheet === sheet &&
				own.row >= startRow &&
				own.row < startRow + height &&
				own.col >= startCol &&
				own.col < startCol + width,
			height: () => height,
			width: () => width,
			cells: (row, col) =>
				own.sheet === sheet && own.row === startRow + row && own.col === startCol + col
					? new CellError(ErrorType.CYCLE)
					: (graph.getScalarValue({ sheet, row: startRow + row, col: startCol + col }) as PluginScalar)
		}
	}

	countif(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(ast.args, state, this.metadata("COUNTIF"), (range: SimpleRangeValue, criterion: PluginScalar) =>
			this.counted(range, [range, criterion])
		)
	}

	countifs(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(ast.args, state, this.metadata("COUNTIFS"), (...conditions: (SimpleRangeValue | PluginScalar)[]) => {
			const [first] = conditions

			return first instanceof SimpleRangeValue ? this.counted(first, conditions) : valueError()
		})
	}

	sumif(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(
			ast.args,
			state,
			this.metadata("SUMIF"),
			(range: SimpleRangeValue, criterion: PluginScalar, values: SimpleRangeValue | undefined) => {
				const cells = this.sized(range, values, ast, state)

				return cells instanceof CellError ? cells : this.summed(cells, [range, criterion])
			}
		)
	}

	sumifs(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(
			ast.args,
			state,
			this.metadata("SUMIFS"),
			(values: SimpleRangeValue, ...conditions: (SimpleRangeValue | PluginScalar)[]) => this.summed(values, conditions)
		)
	}

	averageif(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(
			ast.args,
			state,
			this.metadata("AVERAGEIF"),
			(range: SimpleRangeValue, criterion: PluginScalar, values: SimpleRangeValue | undefined) => {
				const cells = this.sized(range, values, ast, state)

				return cells instanceof CellError ? cells : this.averaged(cells, [range, criterion])
			}
		)
	}

	// AVERAGEIFS(average_range, criteria_range1, criteria1, ...): criteria are read as the engine reads them for SUMIFS.
	averageifs(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(
			ast.args,
			state,
			this.metadata("AVERAGEIFS"),
			(values: SimpleRangeValue, ...conditions: (SimpleRangeValue | PluginScalar)[]) => this.averaged(values, conditions)
		)
	}

	maxifs(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(
			ast.args,
			state,
			this.metadata("MAXIFS"),
			(values: SimpleRangeValue, ...conditions: (SimpleRangeValue | PluginScalar)[]) => this.extreme(values, conditions, true)
		)
	}

	minifs(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(
			ast.args,
			state,
			this.metadata("MINIFS"),
			(values: SimpleRangeValue, ...conditions: (SimpleRangeValue | PluginScalar)[]) => this.extreme(values, conditions, false)
		)
	}

	// A criteria argument as written, an empty cell (or none given) as 0: "If the criteria argument is a reference to
	// an empty cell, the COUNTIFS function treats the empty cell as a 0 value" (support.microsoft.com, and the same
	// for SUMIF, SUMIFS, AVERAGEIF and AVERAGEIFS).
	criterion(ast: PluginCall, state: PluginState): unknown {
		const [arg] = ast.args

		if (arg === undefined) return 0

		const value = this.evaluateAst(arg, state)

		return value === EmptyValue ? 0 : value
	}
}
