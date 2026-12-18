import {
	CellError,
	EmptyValue,
	FunctionArgumentType,
	SimpleRangeValue,
	type ImplementedFunctions,
	type SimpleCellAddress
} from "hyperformula"
import {
	pivotIndex,
	pivotItemOf,
	pivotValue,
	type PivotIndex,
	type PivotLayout,
	type PivotOutValue,
	type PivotTable
} from "../../pivot/compute"
import {
	SheetFunctionPlugin,
	errorOfText,
	refError,
	unmodeledError,
	unwrap,
	valueError,
	type PluginAst,
	type PluginCall,
	type PluginScalar,
	type PluginState
} from "./plugin"
import { nameExpression, type NameHost } from "./reference"

// GETPIVOTDATA(data_field, pivot_table, [field1, item1], ...) (support.microsoft.com "GETPIVOTDATA function"): what a
// pivot table shows for a data field where the items named meet. The table is the one covering the cell pivot_table
// names (its first cell for a range), as the engine running now is told of it (PivotLookup): its records and layout
// as last laid out or refreshed, so the result changes when the table does (the engine calculates every such
// formula again then: formulaEngine.ts pivotsChanged), not when its source does. A table the engine is not told of
// (one this app does not calculate) keeps the formula's stored result, and so does a call the engine does not note for
// that (one in a defined name, or reached through one).

// A formula calling GETPIVOTDATA.
export const CALLS_PIVOT = /GETPIVOTDATA\s*\(/i

// A pivot table as GETPIVOTDATA reads it: its records and its layout.
export interface PivotSnapshot {
	readonly table: PivotTable
	readonly layout: PivotLayout
}

// The pivot table covering a cell of an engine sheet, for a call from the formula at `from`; null where none does,
// undefined where the tables are not known or the formula is not one calculated again when they change.
export type PivotLookup = (from: SimpleCellAddress, sheet: number, row: number, col: number) => PivotSnapshot | null | undefined

let lookup: PivotLookup | null = null

export function withPivots<T>(next: PivotLookup | null, work: () => T): T {
	const previous = lookup

	lookup = next

	try {
		return work()
	} finally {
		lookup = previous
	}
}

// Answers by snapshot, at most MAX_ANSWERS each (cleared past that), and the snapshot's aggregates they are read from
// (made once, at its first question, bounded as pivotIndex bounds them): a table's stay until it is laid out or
// refreshed again, which makes a new snapshot, and are let go then (releasePivotSnapshot).
const MAX_ANSWERS = 65_536

interface Answers {
	readonly index: PivotIndex
	readonly known: Map<string, PivotOutValue | "empty" | "ref">
}

const answers = new WeakMap<PivotSnapshot, Answers>()

export function releasePivotSnapshot(snapshot: PivotSnapshot): void {
	answers.delete(snapshot)
}

function answerOf(snapshot: PivotSnapshot, value: number, pairs: { field: number; item: number }[]): PivotOutValue | "empty" | "ref" {
	pairs.sort((a, b) => a.field - b.field)

	const key = `${String(value)}:${pairs.map(pair => `${String(pair.field)},${String(pair.item)}`).join(";")}`
	let held = answers.get(snapshot)

	if (held === undefined) {
		held = { index: pivotIndex(snapshot.table, snapshot.layout), known: new Map() }
		answers.set(snapshot, held)
	}

	let answer = held.known.get(key)

	if (answer === undefined) {
		answer = pivotValue(snapshot.table, snapshot.layout, value, pairs, held.index)

		if (held.known.size >= MAX_ANSWERS) held.known.clear()

		held.known.set(key, answer)
	}

	return answer
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

// The data field `name` names: its caption ("Sum of Sales"), else the name of the field it summarizes ("Sales"), case
// aside; -1 for none.
function dataFieldOf(snapshot: PivotSnapshot, name: string): number {
	const { values } = snapshot.layout
	const captioned = values.findIndex(value => same(value.name, name))

	if (captioned >= 0) return captioned

	return values.findIndex(value => {
		const field = value.field

		return same(snapshot.table.fields[field]?.name ?? "", name) || same(snapshot.layout.fieldCaptions?.get(field) ?? "", name)
	})
}

// The field `name` names: its own name or the name the table shows it under, case aside; -1 for none.
function fieldOf(snapshot: PivotSnapshot, name: string): number {
	const { fields } = snapshot.table
	const shown = [...(snapshot.layout.fieldCaptions ?? [])].find(([, caption]) => same(caption, name))

	return shown !== undefined ? shown[0] : fields.findIndex(field => same(field.name, name))
}

type AddressNode = PluginAst & {
	readonly reference?: { toSimpleCellAddress(base: SimpleCellAddress): SimpleCellAddress }
	readonly start?: { toSimpleCellAddress(base: SimpleCellAddress): SimpleCellAddress }
}

// Values written in the formula: no reference, as Excel answers them (#REF!).
const LITERALS: ReadonlySet<string> = new Set(["NUMBER", "STRING"])

export class PivotDataFunctions extends SheetFunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		GETPIVOTDATA: {
			method: "getPivotData",
			parameters: [
				{ argumentType: FunctionArgumentType.ANY },
				{ argumentType: FunctionArgumentType.ANY },
				{ argumentType: FunctionArgumentType.ANY, optionalArg: true },
				{ argumentType: FunctionArgumentType.ANY, optionalArg: true }
			],
			repeatLastArgs: 2
		}
	}

	getPivotData(ast: PluginCall, state: PluginState): unknown {
		const { args } = ast
		const [nameArg, tableArg] = args

		if (nameArg === undefined || tableArg === undefined || args.length % 2 !== 0) return valueError()

		const at = this.referenceOf(tableArg, state)

		if (at instanceof CellError) return at

		const name = this.scalarOf(nameArg, state)

		if (name instanceof CellError) return name

		const items: (string | number | boolean)[] = []

		for (let index = 2; index < args.length; index++) {
			const value = this.scalarOf(args[index] as PluginAst, state)

			if (value instanceof CellError) return value

			items.push(value)
		}

		const snapshot = lookup?.(state.formulaAddress, at.sheet, at.row, at.col)

		if (snapshot === undefined) return unmodeledError()
		if (snapshot === null) return refError()

		const value = dataFieldOf(snapshot, String(name))

		if (value < 0) return refError()

		const pairs: { field: number; item: number }[] = []

		for (let index = 0; index + 1 < items.length; index += 2) {
			const field = fieldOf(snapshot, String(items[index]))
			const source = snapshot.table.fields[field]

			if (source === undefined) return refError()

			const item = pivotItemOf(source, items[index + 1] as string | number | boolean)

			if (item < 0) return refError()

			pairs.push({ field, item })
		}

		const answer = answerOf(snapshot, value, pairs)

		switch (answer) {
			case "ref":
				return refError()
			case "empty":
				return EmptyValue
		}

		if (answer.kind === "number") return answer.number
		if (answer.kind === "text") return answer.text

		return errorOfText(answer.text)
	}

	// The cell a reference argument names (a range's first cell), a defined name's reference followed; #REF! for a
	// value, the unmodeled error for anything else (the stored result kept).
	private referenceOf(arg: PluginAst, state: PluginState): SimpleCellAddress | CellError {
		let node = unwrap(arg) as AddressNode

		if (node.type === ("NAMED_EXPRESSION" as PluginAst["type"])) {
			const named = nameExpression(this as unknown as NameHost, node, state.formulaAddress.sheet)

			if (named === null) return unmodeledError()

			node = named.expression as AddressNode
		}

		if (node.type === ("CELL_REFERENCE" as PluginAst["type"]) && node.reference !== undefined)
			return node.reference.toSimpleCellAddress(state.formulaAddress)
		if (node.type === ("CELL_RANGE" as PluginAst["type"]) && node.start !== undefined)
			return node.start.toSimpleCellAddress(state.formulaAddress)

		const value = this.evaluateAst(node, state)

		if (value instanceof CellError) return value
		if (value instanceof SimpleRangeValue && value.range !== undefined) return value.range.start
		if (LITERALS.has(node.type)) return refError()

		return unmodeledError()
	}

	// An argument's value: a one-cell range its value, a number as text reads it; #VALUE! for a larger range.
	private scalarOf(arg: PluginAst, state: PluginState): string | number | boolean | CellError {
		let value = this.evaluateAst(arg, state) as PluginScalar | SimpleRangeValue

		if (value instanceof SimpleRangeValue) {
			if (value.width() !== 1 || value.height() !== 1) return valueError()

			value = value.data[0]?.[0] as PluginScalar
		}

		if (value instanceof CellError) return value
		if (value === EmptyValue || value === undefined) return ""
		if (typeof value === "string" || typeof value === "boolean") return value

		return this.numberOf(value)
	}
}
