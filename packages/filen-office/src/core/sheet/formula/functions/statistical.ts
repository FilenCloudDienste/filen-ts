import {
	CellError,
	EmptyValue,
	FunctionArgumentType,
	HyperFormula,
	SimpleRangeValue,
	type FunctionPlugin,
	type ImplementedFunctions
} from "hyperformula"
import { regress } from "./matrix"
import {
	ARRAY_ARGUMENTS,
	naError,
	numError,
	rawNumber,
	refError,
	SheetFunctionPlugin,
	unwrap,
	valueError,
	type PluginAst,
	type PluginCall,
	type PluginScalar,
	type PluginState,
	type PluginValue
} from "./plugin"
import { countBelow, keptNumbers, kurtosis, linearFit, mode, modes, rangeNumbers, sortedNumbers } from "./statistics"

// Statistical functions the engine lacks, as support.microsoft.com defines them.

const NUMBERS = { parameters: [{ argumentType: FunctionArgumentType.ANY }], repeatLastArgs: 1, ...ARRAY_ARGUMENTS }
const RANKS = {
	parameters: [
		{ argumentType: FunctionArgumentType.NUMBER },
		{ argumentType: FunctionArgumentType.RANGE },
		{ argumentType: FunctionArgumentType.NUMBER, defaultValue: 0 }
	]
}
const FORECASTS = {
	parameters: [
		{ argumentType: FunctionArgumentType.NUMBER },
		{ argumentType: FunctionArgumentType.RANGE },
		{ argumentType: FunctionArgumentType.RANGE }
	],
	...ARRAY_ARGUMENTS
}

export class StatisticalFunctions extends SheetFunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		RANK: { method: "rankEq", ...RANKS },
		"RANK.EQ": { method: "rankEq", ...RANKS },
		"RANK.AVG": { method: "rankAvg", ...RANKS },
		FORECAST: { method: "forecast", ...FORECASTS },
		"FORECAST.LINEAR": { method: "forecast", ...FORECASTS },
		TREND: {
			method: "trend",
			parameters: [
				{ argumentType: FunctionArgumentType.RANGE },
				{ argumentType: FunctionArgumentType.RANGE, optionalArg: true },
				{ argumentType: FunctionArgumentType.RANGE, optionalArg: true },
				{ argumentType: FunctionArgumentType.BOOLEAN, defaultValue: true }
			],
			...ARRAY_ARGUMENTS
		},
		FREQUENCY: {
			method: "frequency",
			parameters: [{ argumentType: FunctionArgumentType.RANGE }, { argumentType: FunctionArgumentType.RANGE }],
			...ARRAY_ARGUMENTS
		},
		MODE: { method: "modeSingle", ...NUMBERS },
		"MODE.SNGL": { method: "modeSingle", ...NUMBERS },
		"MODE.MULT": { method: "modeMultiple", ...NUMBERS },
		KURT: { method: "kurt", ...NUMBERS }
	}

	// The numbers of the arguments of MODE and KURT (support.microsoft.com): in a range, array or reference only
	// numbers count; typed directly, logical values and text that reads as a number count too, other text is
	// #VALUE!. Errors are raised.
	private numbers(args: readonly PluginAst[], state: PluginState): number[] | CellError {
		const out: number[] = []

		for (const arg of args) {
			const node = unwrap(arg)
			const value = this.evaluateAst(node, state)

			if (value instanceof SimpleRangeValue) {
				const error = rangeNumbers(value.data, out)

				if (error !== null) return error

				continue
			}

			if (value instanceof CellError) return value
			if (value === EmptyValue) continue

			const number = rawNumber(value)

			if (number !== undefined) {
				out.push(number)
				continue
			}

			if (node.type === ("CELL_REFERENCE" as PluginAst["type"])) continue

			if (typeof value === "boolean") out.push(value ? 1 : 0)
			else {
				const read = this.numberOf(value)

				if (read instanceof CellError) return read

				out.push(read)
			}
		}

		return out
	}

	modeSingle(ast: PluginCall, state: PluginState): unknown {
		const numbers = this.numbers(ast.args, state)

		return numbers instanceof CellError ? numbers : mode(numbers)
	}

	// MODE.MULT: every most frequent number, as a vertical array.
	modeMultiple(ast: PluginCall, state: PluginState): unknown {
		const numbers = this.numbers(ast.args, state)

		if (numbers instanceof CellError) return numbers

		const found = modes(numbers)

		return found instanceof CellError ? found : SimpleRangeValue.onlyNumbers(found.map(value => [value]))
	}

	kurt(ast: PluginCall, state: PluginState): unknown {
		const numbers = this.numbers(ast.args, state)

		return numbers instanceof CellError ? numbers : kurtosis(numbers)
	}

	private rank(ast: PluginCall, state: PluginState, name: string, average: boolean): unknown {
		return this.runFunction(ast.args, state, this.metadata(name), (number: number, ref: SimpleRangeValue, order: number) => {
			const sorted = keptNumbers(this.dependencyGraph, ref)
			let before = 0
			let ties = 0

			if (sorted instanceof CellError) return sorted

			if (sorted !== null) {
				const below = countBelow(sorted, number, false)

				ties = countBelow(sorted, number, true) - below
				before = order === 0 ? sorted.length - below - ties : below
			} else {
				const numbers: number[] = []
				const error = rangeNumbers(ref.data, numbers)

				if (error !== null) return error

				for (const value of numbers) {
					if (value === number) ties++
					else if (order === 0 ? value > number : value < number) before++
				}
			}

			if (ties === 0) return naError()

			return average ? before + (ties + 1) / 2 : before + 1
		})
	}

	// RANK and RANK.EQ: the number's place among the numbers of ref, ties sharing the best; order 0 (or omitted)
	// descending.
	rankEq(ast: PluginCall, state: PluginState): unknown {
		return this.rank(ast, state, ast.procedureName.toUpperCase() === "RANK" ? "RANK" : "RANK.EQ", false)
	}

	// RANK.AVG: ties share the average of their places.
	rankAvg(ast: PluginCall, state: PluginState): unknown {
		return this.rank(ast, state, "RANK.AVG", true)
	}

	// FORECAST and FORECAST.LINEAR(x, known_ys, known_xs): the linear regression's value at x.
	forecast(ast: PluginCall, state: PluginState): unknown {
		const name = ast.procedureName.toUpperCase().endsWith("LINEAR") ? "FORECAST.LINEAR" : "FORECAST"

		return this.runFunction(ast.args, state, this.metadata(name), (x: number, ys: SimpleRangeValue, xs: SimpleRangeValue) => {
			const fit = linearFit(ys, xs)

			if (fit instanceof CellError) return fit

			return fit.yMean + fit.slope * (x - fit.xMean)
		})
	}

	// TREND(known_ys, [known_xs], [new_xs], [const]): the least-squares line (or plane, with several predictors) at
	// new_xs, as an array of new_xs's shape. known_xs defaults to 1, 2, 3, ...; new_xs to known_xs. A predictor that adds
	// nothing (constant, or a combination of those before it) is left out of the fit, as LINEST leaves it out; new_xs
	// without a value for each of several predictors is #REF!.
	trend(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(
			ast.args,
			state,
			this.metadata("TREND"),
			(knownYs: SimpleRangeValue, knownXs: SimpleRangeValue | undefined, newXs: SimpleRangeValue | undefined, intercept: boolean) => {
				const yRows = knownYs.data
				const ys: number[] = []
				const yError = rangeNumbers(yRows, ys)

				if (yError !== null) return yError
				if (ys.length !== yRows.length * (yRows[0]?.length ?? 0)) return valueError()

				const column = knownYs.width() === 1
				const n = ys.length
				const xRows = knownXs?.data ?? (column ? ys.map((_, index) => [index + 1]) : [ys.map((_, index) => index + 1)])
				// Observations by predictor: one predictor over the same shape as known_ys, else one per column (known_ys
				// a column) or per row (known_ys a row).
				const observations = (rows: readonly (readonly PluginScalar[])[], one: boolean): number[][] | CellError => {
					const numbers: number[] = []
					const error = rangeNumbers(rows, numbers)

					if (error !== null) return error
					if (numbers.length !== rows.length * (rows[0]?.length ?? 0)) return valueError()
					if (one) return numbers.map(value => [value])

					const byColumn = column
					const count = byColumn ? rows.length : (rows[0]?.length ?? 0)
					const width = byColumn ? (rows[0]?.length ?? 0) : rows.length

					return Array.from({ length: count }, (_, at) =>
						Array.from({ length: width }, (__, k) => rawNumber((byColumn ? rows[at]?.[k] : rows[k]?.[at]) ?? EmptyValue) ?? 0)
					)
				}
				const xCount = xRows.length * (xRows[0]?.length ?? 0)
				const single = xCount === n
				const known = observations(xRows, single)

				if (known instanceof CellError) return known
				if (known.length !== n) return naError()

				const k = known[0]?.length ?? 1
				const fit = regress(
					Float64Array.from(ys),
					Array.from({ length: k }, (_, j) => Float64Array.from(known, values => values[j] ?? 0)),
					intercept
				)

				if (fit instanceof CellError) return fit

				const targetRows = newXs?.data ?? xRows
				const predict = (values: readonly number[]): number =>
					values.reduce((total, value, index) => total + value * (fit.slopes[index] ?? 0), fit.constant)

				if (k === 1) {
					const out: number[][] = []

					for (const row of targetRows) {
						const line: number[] = []

						for (const value of row) {
							const number = rawNumber(value)

							if (number === undefined) return valueError()

							line.push(predict([number]))
						}

						out.push(line)
					}

					return SimpleRangeValue.onlyNumbers(out)
				}

				const targets = observations(targetRows, false)

				if (targets instanceof CellError) return targets
				if (targets[0]?.length !== k) return refError()

				const results = targets.map(predict)

				return SimpleRangeValue.onlyNumbers(column ? results.map(value => [value]) : [results])
			}
		)
	}

	// FREQUENCY(data_array, bins_array): how many values fall at or below each bin and above the one before (bins in
	// their order of value, counts in the bins' own order), then how many are above every bin; a vertical array.
	frequency(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(ast.args, state, this.metadata("FREQUENCY"), (data: SimpleRangeValue, bins: SimpleRangeValue) => {
			const values: number[] = []
			const limits: number[] = []
			const error = rangeNumbers(data.data, values) ?? rangeNumbers(bins.data, limits)

			if (error !== null) return error

			const order = limits.map((_, index) => index).sort((a, z) => (limits[a] ?? 0) - (limits[z] ?? 0))
			const counts = new Array<number>(limits.length + 1).fill(0)

			for (const value of values) {
				let low = 0
				let high = order.length

				// The first bin, in value order, at or above the value.
				while (low < high) {
					const mid = (low + high) >> 1

					if ((limits[order[mid] ?? 0] ?? 0) >= value) high = mid
					else low = mid + 1
				}

				const target = low < order.length ? (order[low] ?? limits.length) : limits.length

				counts[target] = (counts[target] ?? 0) + 1
			}

			return SimpleRangeValue.onlyNumbers(counts.map(count => [count]))
		})
	}
}

type EngineMethod = (this: FunctionPlugin, ast: PluginCall, state: PluginState) => unknown

let installed = false

// The engine's MEDIAN, LARGE, SMALL, PERCENTILE and QUARTILE (which copy and sort their range at every call) reading the
// numbers kept in order for the calls over it (sortedNumbers), once. Otherwise as the engine's: k truncated, past the
// count #NUM!, as is any of them of no numbers.
export function installOrderStatistics(): void {
	if (installed) return

	installed = true

	const prototype = HyperFormula.getFunctionPlugin("MEDIAN")?.prototype as unknown as
		| Partial<Record<"median" | "large" | "small", EngineMethod>>
		| undefined

	if (prototype?.median === undefined || prototype.large === undefined || prototype.small === undefined) throw new Error("No MEDIAN")

	// What PERCENTILE, QUARTILE and their variants read their range with.
	const percentiles = HyperFormula.getFunctionPlugin("PERCENTILE.INC")?.prototype as unknown as
		| { getSortedValues?: (this: FunctionPlugin, range: SimpleRangeValue) => Float64Array | CellError }
		| undefined

	if (percentiles?.getSortedValues === undefined) throw new Error("No PERCENTILE")

	percentiles.getSortedValues = function (range) {
		const sorted = sortedNumbers(this.dependencyGraph, range)

		return sorted instanceof CellError || sorted.length > 0 ? sorted : numError()
	}

	prototype.median = function (ast, state) {
		return this.runFunction(ast.args, state, this.metadata("MEDIAN"), (...args: PluginValue[]) => {
			const [only] = args
			const numbers =
				args.length === 1 && only instanceof SimpleRangeValue
					? sortedNumbers(this.dependencyGraph, only)
					: this.arithmeticHelper.coerceNumbersExactRanges(args)

			if (numbers instanceof CellError) return numbers

			const sorted = numbers instanceof Float64Array ? numbers : Float64Array.from(numbers).sort()
			const upper = sorted[sorted.length >> 1]

			if (upper === undefined) return numError()

			return sorted.length % 2 === 0 ? ((sorted[sorted.length / 2 - 1] as number) + upper) / 2 : upper
		})
	}

	prototype.large = function (ast, state) {
		return this.runFunction(ast.args, state, this.metadata("LARGE"), (range: SimpleRangeValue, k: number) => {
			const sorted = sortedNumbers(this.dependencyGraph, range)

			return sorted instanceof CellError ? sorted : (sorted[sorted.length - Math.trunc(k)] ?? numError())
		})
	}

	prototype.small = function (ast, state) {
		return this.runFunction(ast.args, state, this.metadata("SMALL"), (range: SimpleRangeValue, k: number) => {
			const sorted = sortedNumbers(this.dependencyGraph, range)

			return sorted instanceof CellError ? sorted : (sorted[Math.trunc(k) - 1] ?? numError())
		})
	}
}
