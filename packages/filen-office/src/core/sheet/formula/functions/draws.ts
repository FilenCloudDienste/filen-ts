import { CellError, ErrorType, HyperFormula, type FunctionPlugin, type SimpleCellAddress } from "hyperformula"
import { richNumber } from "../displayedPrecision"
import type { PluginCall, PluginState } from "./plugin"

// The random numbers a recalculation draws (RAND, RANDBETWEEN, RANDARRAY). Excel calculates a formula once per
// recalculation; here one that dynamic arrays spill into, or a volatile one beside them, is calculated again round by
// round (formulaEngine.ts followingRounds). Drawing others each time, the rounds would never end, and an array would
// show parts of two draws.

interface Drawn {
	readonly numbers: number[]
	next: number
	run: number
}

// The numbers each formula drew, given to it again from the first in every run.
export class Draws {
	private readonly cells = new Map<string, Drawn>()
	private run = 0

	// A calculation of the engine starts.
	restart(): void {
		this.run++
	}

	of(address: SimpleCellAddress): () => number {
		const key = `${String(address.sheet)},${String(address.row)},${String(address.col)}`
		const drawn = this.cells.get(key) ?? { numbers: [], next: 0, run: this.run }

		this.cells.set(key, drawn)

		return () => {
			// One a run calculates more than once (a data table's cases) draws on.
			if (drawn.run !== this.run) {
				drawn.run = this.run
				drawn.next = 0
			}

			return (drawn.numbers[drawn.next++] ??= Math.random())
		}
	}
}

let current: Draws | null = null

export function withDraws<T>(draws: Draws | null, work: () => T): T {
	const previous = current

	current = draws

	try {
		return work()
	} finally {
		current = previous
	}
}

// Where the formula at `address` draws its numbers from (0 up to 1), one a call.
export function drawing(address: SimpleCellAddress): () => number {
	return current === null ? Math.random : current.of(address)
}

interface FormulaVertex {
	isComputed(): boolean
	getCellValue(): unknown
	setCellValue(value: unknown): unknown
}

let installedDates = false

// Has a formula that gives the date it held, meanwhile, keep that value: the engine gives a new object each time and
// takes it for a change, so all that reads a cell of today's date would calculate again in every round. Once, before the
// first engine is built.
export function installHeldDates(licenseKey: string): void {
	if (installedDates) return

	installedDates = true

	const probe = HyperFormula.buildEmpty({ licenseKey })

	try {
		const prototype = Object.getPrototypeOf(probe.evaluator) as { recomputeFormulaVertexValue?: (vertex: FormulaVertex) => unknown }
		const recompute = prototype.recomputeFormulaVertexValue

		if (typeof recompute !== "function") throw new Error("spreadsheet: no engine evaluator")

		prototype.recomputeFormulaVertexValue = function (vertex) {
			const held = current !== null && vertex.isComputed() ? vertex.getCellValue() : undefined
			const value = recompute.call(this, vertex)

			return richNumber(held) &&
				richNumber(value) &&
				held.val === value.val &&
				held.format === value.format &&
				held.constructor === value.constructor
				? vertex.setCellValue(held)
				: value
		}
	} finally {
		probe.destroy()
	}
}

type Run = (args: PluginCall["args"], state: PluginState, metadata: unknown, calculate: (...args: number[]) => unknown) => unknown

interface Plugin {
	readonly runFunction: Run
	metadata(name: string): unknown
}

let installed = false

// Has the engine's own RAND and RANDBETWEEN draw from there (once).
export function installDraws(): void {
	if (installed) return

	installed = true

	const prototype = HyperFormula.getFunctionPlugin("RAND")?.prototype as FunctionPlugin | undefined

	if (prototype === undefined || !("rand" in prototype) || !("randbetween" in prototype)) throw new Error("No RAND")

	Object.assign(prototype, {
		rand(this: Plugin, ast: PluginCall, state: PluginState): unknown {
			return this.runFunction(ast.args, state, this.metadata("RAND"), drawing(state.formulaAddress))
		},
		randbetween(this: Plugin, ast: PluginCall, state: PluginState): unknown {
			const draw = drawing(state.formulaAddress)

			// As the engine's own.
			return this.runFunction(ast.args, state, this.metadata("RANDBETWEEN"), (lower = 0, upper = 0) => {
				if (upper < lower) return new CellError(ErrorType.NUM)

				const low = Math.ceil(lower)
				const high = Math.max(Math.floor(upper), low)

				return low + Math.floor(draw() * (high - low + 1))
			})
		}
	})
}
