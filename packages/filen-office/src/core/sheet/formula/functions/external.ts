import { EmptyValue, FunctionArgumentType, SimpleRangeValue, type ImplementedFunctions } from "hyperformula"
import { EXTERNAL_FUNCTION } from "../../functions/engineNames"
import { SHEET_MAX_COLS } from "../../protocol"
import type { ExternalArea, ExternalAreas, ExternalValue } from "../externalValues"
import { errorOfText, SheetFunctionPlugin, unmodeledError, unwrap, type PluginCall, type PluginScalar } from "./plugin"

// FILEN.EXTERNAL(id): the cells of another workbook a reference names, as the values the file keeps of them
// (externalValues.ts), a blank one an empty cell. Given once per distinct reference instead of written into each formula.

// The engine running now's references into other workbooks.
let current: ExternalAreas | null = null

export function withExternalAreas<T>(next: ExternalAreas | null, work: () => T): T {
	const previous = current

	current = next

	try {
		return work()
	} finally {
		current = previous
	}
}

// Each reference's values, built once: ExternalAreas bounds the cells all of them span (MAX_EXTERNAL_AREA_CELLS).
const kept = new WeakMap<ExternalArea, PluginScalar[][]>()

function scalar(value: ExternalValue | undefined): PluginScalar {
	if (value === undefined) return EmptyValue
	if (typeof value === "object") return errorOfText(value.error.toUpperCase())

	return value
}

function areaRows(area: ExternalArea): PluginScalar[][] {
	const known = kept.get(area)

	if (known !== undefined) return known

	const rows: PluginScalar[][] = []

	for (let row = area.startRow; row <= area.endRow; row++) {
		const cols: PluginScalar[] = []

		for (let col = area.startCol; col <= area.endCol; col++) cols.push(scalar(area.data.cells.get(row * SHEET_MAX_COLS + col)))

		rows.push(cols)
	}

	if (area.padded) rows[0]?.push(EmptyValue)

	kept.set(area, rows)

	return rows
}

export class ExternalFunctions extends SheetFunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		[EXTERNAL_FUNCTION]: { method: "external", parameters: [{ argumentType: FunctionArgumentType.ANY }] }
	}

	external(ast: PluginCall): unknown {
		const arg = ast.args[0]
		const node = arg === undefined ? undefined : (unwrap(arg) as { readonly value?: unknown })
		const id = node?.value
		const areas = current
		const area = areas === null || typeof id !== "number" ? undefined : areas.area(id)

		// No engine told of the reference: the formula keeps its stored result.
		if (areas === null || area === undefined) return unmodeledError()
		if (area.single) return scalar(area.data.cells.get(area.startRow * SHEET_MAX_COLS + area.startCol))

		// A copy at each call: array arithmetic writes its result into the values of an operand that is no range of cells.
		return SimpleRangeValue.onlyValues(areaRows(area).map(row => row.slice()))
	}
}
