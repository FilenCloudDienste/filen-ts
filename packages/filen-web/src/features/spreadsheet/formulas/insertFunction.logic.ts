import { sheetFunctions, type ArgumentId, type FunctionCategory, type SheetFunction } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import type { PreviewKey } from "@/lib/i18n"

// The Insert Function dialog's data (Excel's Insert Function and Function Arguments dialogs, Calc's Function Wizard):
// the catalogue's functions by category, a search over their names, and the call the arguments typed make.

// Excel's categories, in the order of its Formulas ▸ Function Library and its dialog's list.
export const FUNCTION_CATEGORIES: readonly { readonly category: FunctionCategory; readonly key: PreviewKey }[] = [
	{ category: "financial", key: "previewSheetFunctionCategory_financial" },
	{ category: "logical", key: "previewSheetFunctionCategory_logical" },
	{ category: "text", key: "previewSheetFunctionCategory_text" },
	{ category: "dateTime", key: "previewSheetFunctionCategory_dateTime" },
	{ category: "lookup", key: "previewSheetFunctionCategory_lookup" },
	{ category: "math", key: "previewSheetFunctionCategory_math" },
	{ category: "statistical", key: "previewSheetFunctionCategory_statistical" },
	{ category: "engineering", key: "previewSheetFunctionCategory_engineering" },
	{ category: "cube", key: "previewSheetFunctionCategory_cube" },
	{ category: "information", key: "previewSheetFunctionCategory_information" },
	{ category: "compatibility", key: "previewSheetFunctionCategory_compatibility" },
	{ category: "web", key: "previewSheetFunctionCategory_web" },
	{ category: "database", key: "previewSheetFunctionCategory_database" },
	{ category: "addIn", key: "previewSheetFunctionCategory_addIn" }
]

// The Function Library's own menus (Excel's ribbon); the rest are under More Functions.
export const LIBRARY_CATEGORIES: readonly FunctionCategory[] = ["financial", "logical", "text", "dateTime", "lookup", "math"]

// The functions of a category ("all": every one), those whose name holds `search` first when one is typed (the names
// starting with it before the others), each in name order. Functions the app cannot calculate stay listed: a file's
// saved result is kept for them, as typing them would.
export function listedFunctions(category: FunctionCategory | "all", search: string): SheetFunction[] {
	const query = search.trim().toUpperCase()
	const listed = sheetFunctions().filter(
		entry => (category === "all" || entry.category === category) && (query === "" || entry.name.includes(query))
	)

	return listed.sort((a, b) => {
		const aStarts = query !== "" && a.name.startsWith(query)
		const bStarts = query !== "" && b.name.startsWith(query)

		return aStarts === bStarts ? a.name.localeCompare(b.name) : aStarts ? -1 : 1
	})
}

// The fields the Function Arguments step shows for `given` values typed so far: every fixed argument, and the
// repeating group once per time given plus one empty more (up to maxArgs), as Excel adds a field once the last is filled.
export function argumentFields(entry: SheetFunction, given: readonly string[]): { readonly id: ArgumentId; readonly optional: boolean }[] {
	const fixed = entry.args.filter(argument => !argument.repeats)
	const repeating = entry.args.filter(argument => argument.repeats)
	const fields: { id: ArgumentId; optional: boolean }[] = fixed.map(argument => ({ id: argument.id, optional: argument.optional }))

	if (repeating.length === 0) {
		return fields.slice(0, entry.maxArgs)
	}

	// The repeating group's fields given so far (a last group filled in part counts whole), and one group more.
	const past = Math.max(0, given.length - fixed.length)
	let filled = past

	while (filled > 0 && (given[fixed.length + filled - 1] ?? "").trim() === "") {
		filled--
	}

	const groups = Math.ceil(filled / repeating.length) + 1

	for (let group = 0; group < groups && fields.length < entry.maxArgs; group++) {
		for (const argument of repeating) {
			if (fields.length >= entry.maxArgs) {
				break
			}

			// A repeat past the first is optional, as the catalogue's "[number2], ..." is.
			fields.push({ id: argument.id, optional: argument.optional || group > 0 })
		}
	}

	return fields
}

// The call the dialog writes: NAME(arguments), empty trailing arguments dropped and empty ones between kept as
// omitted (an empty argument, as Excel writes "IF(A1,,1)").
export function functionCall(name: string, values: readonly string[], separator: string): string {
	let end = values.length

	while (end > 0 && (values[end - 1] ?? "").trim() === "") {
		end--
	}

	return `${name}(${values
		.slice(0, end)
		.map(value => value.trim())
		.join(separator)})`
}

// The entry the dialog leaves in the cell: the call on its own as a new formula, or added to the end of an open
// formula's text (which keeps what was typed before it).
export function entryWithCall(open: string | null, call: string): string {
	if (open === null || !open.startsWith("=")) {
		return `=${call}`
	}

	const trimmed = open.trimEnd()

	return trimmed === "=" ? `=${call}` : `${trimmed}${/[(,;+\-*/^&=<>:]$/.test(trimmed) ? "" : "+"}${call}`
}

// The dialog asked for from outside (the formula bar's fx, the Formulas ribbon, Ctrl+F2), with the function to start
// at when one was picked from a ribbon menu. The feature registers what opens it while it is mounted.
const handlers = new WeakMap<SheetGridModel, (name: string | null) => void>()

export function registerInsertFunction(model: SheetGridModel, handler: (name: string | null) => void): () => void {
	handlers.set(model, handler)

	return () => {
		if (handlers.get(model) === handler) {
			handlers.delete(model)
		}
	}
}

export function requestInsertFunction(model: SheetGridModel, name: string | null = null): void {
	handlers.get(model)?.(name)
}
