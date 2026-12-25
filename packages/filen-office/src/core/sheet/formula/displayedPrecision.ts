import { HyperFormula, SimpleRangeValue } from "hyperformula"

// Excel's "Set precision as displayed" (calcPr fullPrecision="0", LibreOffice's "Precision as shown"): a formula's
// number is kept as its cell's format shows it, so what reads it calculates with that; an array's each as the cell it
// goes into shows it (a dynamic array's spilled values: formulaEngine.ts). The engine's evaluation of a
// formula's value is wrapped once, its evaluator found from a throwaway engine (HyperFormula is pinned exactly).

// The number a formula cell keeps (engine sheet id, row, col): `value` as the cell's format shows it.
export type DisplayedNumber = (sheet: number, row: number, col: number, value: number) => number

interface Address {
	readonly sheet: number
	readonly row: number
	readonly col: number
}

type Evaluate = (this: unknown, ast: unknown, state: { readonly formulaAddress: Address }) => unknown

// A value a formula gives into cell (engine sheet id, row, col) as that cell shows it: a number (RichNumber too)
// rounded as `displayed` has it, anything else as it is.
export function displayedScalar<T>(displayed: DisplayedNumber, sheet: number, row: number, col: number, value: T): T {
	if (typeof value === "number") return displayed(sheet, row, col, value) as T
	if (!richNumber(value)) return value

	const rounded = displayed(sheet, row, col, value.val)

	if (rounded === value.val) return value

	const Rich = (value as object).constructor as new (val: number, format?: string) => T

	return new Rich(rounded, value.format)
}

// An array a formula gives over the cells from (row, col) on (a legacy array formula's), each number as its cell shows it.
function displayedArray(displayed: DisplayedNumber, sheet: number, row: number, col: number, value: SimpleRangeValue): SimpleRangeValue {
	const data = value.data
	let shown: unknown[][] | null = null

	for (let r = 0; r < data.length; r++) {
		const line = data[r] ?? []

		for (let c = 0; c < line.length; c++) {
			const cell = line[c]
			const next = displayedScalar(displayed, sheet, row + r, col + c, cell)

			if (next === cell) continue

			shown ??= data.map(own => [...own])

			const target = shown[r]

			if (target !== undefined) target[c] = next
		}
	}

	return shown === null ? value : SimpleRangeValue.onlyValues(shown as SimpleRangeValue["data"])
}

// The engine's number carrying a format of its own (RichNumber: a date, a percent, a currency).
interface RichNumber {
	readonly val: number
	readonly format?: string
}

export function richNumber(value: unknown): value is RichNumber {
	return typeof value === "object" && value !== null && typeof (value as { val?: unknown }).val === "number"
}

// The rounding in force for the engine calculating now (FormulaEngine sets it around every call into it).
let active: DisplayedNumber | null = null

export function withDisplayedPrecision<T>(displayed: DisplayedNumber | null, work: () => T): T {
	const previous = active

	active = displayed

	try {
		return work()
	} finally {
		active = previous
	}
}

// What the formula at `address` gives (a value or an array) as the rounding in force has it; as it is for none.
export function displayedValue<T>(address: Address, value: T): T | SimpleRangeValue {
	const displayed = active

	if (displayed === null) return value

	const { sheet, row, col } = address

	return value instanceof SimpleRangeValue
		? displayedArray(displayed, sheet, row, col, value)
		: displayedScalar(displayed, sheet, row, col, value)
}

let installed = false

export function installDisplayedPrecision(licenseKey: string): void {
	if (installed) return

	installed = true

	const probe = HyperFormula.buildEmpty({ licenseKey })

	try {
		const prototype = Object.getPrototypeOf(probe.evaluator) as { evaluateAstToCellValue?: Evaluate }
		const evaluate = prototype.evaluateAstToCellValue

		if (typeof evaluate !== "function") throw new Error("spreadsheet: no engine evaluator")

		prototype.evaluateAstToCellValue = function (ast, state) {
			return displayedValue(state.formulaAddress, evaluate.call(this, ast, state))
		}
	} finally {
		probe.destroy()
	}
}
