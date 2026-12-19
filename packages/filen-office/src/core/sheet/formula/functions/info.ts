import {
	CellError,
	EmptyValue,
	ErrorType,
	FunctionArgumentType,
	SimpleRangeValue,
	type ImplementedFunctions,
	type SimpleCellAddress
} from "hyperformula"
import { columnName } from "../../refs/cellRef"
import { sheetNameNeedsQuotes } from "../../refs/formulaRefs"
import { cellFacts, recalcManual, recordRead, recordSheetReader, workbookFileName } from "./indirect"
import {
	naError,
	rawValue,
	refError,
	SheetFunctionPlugin,
	unwrap,
	valueError,
	type PluginAst,
	type PluginCall,
	type PluginState,
	type RawEvaluation
} from "./plugin"

// CELL and INFO (support.microsoft.com "CELL function", "INFO function"), answered from the workbook: a cell's
// value, place, number format, protection and column width, the workbook's file name and calculation mode. What only
// the running Excel knows (its directory, operating system version, release) is #N/A. Both calculate at every
// recalculation, as Excel's do.

// What CELL reads of a cell besides its value.
export interface CellFacts {
	// The number format code (General for none).
	readonly format: string
	readonly locked: boolean
	// The column's width in characters of the default font.
	readonly width: number
	// The horizontal alignment (ECMA-376 Part 1 §18.18.40 ST_HorizontalAlignment); undefined for general.
	readonly horizontal: string | undefined
}

const DATE_PARTS = /[dmy]/i
const CURRENCY = /[$€£¥]/
const TIME_PARTS = /[hs]/i

// A format code's sections with literal text ("…", \x), space and fill placeholders (_x, *x) and bracketed parts
// other than colours and currencies removed; colours kept as [color], a currency sign as $.
function sections(code: string): string[] {
	const out: string[] = []
	let part = ""

	for (let i = 0; i < code.length; i++) {
		const char = code[i] ?? ""

		if (char === '"') {
			const end = code.indexOf('"', i + 1)

			// A quoted currency sign ("$"#,##0.00, as Excel writes its currency formats) still makes one.
			if (CURRENCY.test(code.slice(i + 1, end < 0 ? code.length : end))) part += "$"

			i = end < 0 ? code.length : end
		} else if (char === "\\") {
			if (CURRENCY.test(code[i + 1] ?? "")) part += "$"

			i++
		} else if (char === "_" || char === "*") i++
		else if (char === "[") {
			const end = code.indexOf("]", i + 1)
			const inner = end < 0 ? "" : code.slice(i + 1, end)

			if (/^(?:black|blue|cyan|green|magenta|red|white|yellow|color\s*\d+)$/i.test(inner)) part += "[color]"
			else if (/^\$[^-\]]+/.test(inner)) part += "$"
			else if (/^(?:h+|m+|s+)$/i.test(inner)) part += inner

			i = end < 0 ? code.length : end
		} else if (char === ";") {
			out.push(part)
			part = ""
		} else part += char
	}

	out.push(part)

	return out
}

// The digits after a section's decimal point.
function decimals(section: string): number {
	const point = section.indexOf(".")

	if (point < 0) return 0

	const after = /^[0#?]*/.exec(section.slice(point + 1))

	return after?.[0].length ?? 0
}

// CELL("format"): the code Excel's table gives a number format (G, F2, ,0, C2, P0, S2, D1…D9), "-" after it where
// negative numbers show in colour, "()" where positive numbers show in parentheses.
export function cellFormatCode(code: string): string {
	const parts = sections(code)
	const first = parts[0] ?? ""
	const plain = first.replaceAll("[color]", "")
	let base: string

	if (/^\s*general\s*$/i.test(plain) || plain.trim() === "" || plain.includes("@")) base = "G"
	else if (DATE_PARTS.test(plain.replace(/e[+-]/gi, "")) || TIME_PARTS.test(plain.replace(/e[+-]/gi, ""))) base = dateCode(plain)
	// A fraction.
	else if (plain.includes("/")) base = "G"
	else {
		const places = String(Math.min(decimals(plain), 15))

		if (plain.includes("%")) base = `P${places}`
		else if (/e[+-]/i.test(plain)) base = `S${places}`
		else if (CURRENCY.test(plain)) base = `C${places}`
		else if (/[0#?],[0#?]/.test(plain)) base = `,${places}`
		else base = `F${places}`
	}

	return `${base}${negativeColour(parts) ? "-" : ""}${positiveParentheses(first) ? "()" : ""}`
}

// D1…D9 for a date or time format (Excel's table; the codes it lists, and the nearest for others).
function dateCode(section: string): string {
	const text = section.toLowerCase()

	if (/[hs]/.test(text) && !/[dy]/.test(text)) {
		const ampm = /am\/pm|a\/p/.test(text)
		const seconds = text.includes("s")

		return ampm ? (seconds ? "D6" : "D7") : seconds ? "D8" : "D9"
	}

	const monthName = /mmm/.test(text)
	const day = text.includes("d")
	const year = text.includes("y")

	if (monthName) return day && year ? "D1" : day ? "D2" : year ? "D3" : "D1"
	if (day && !year) return "D5"

	return "D4"
}

function negativeColour(parts: readonly string[]): boolean {
	return (parts[1] ?? "").includes("[color]")
}

function positiveParentheses(first: string): boolean {
	return first.includes("(")
}

const INFO_TYPES: ReadonlySet<string> = new Set([
	"directory",
	"numfile",
	"origin",
	"osversion",
	"recalc",
	"release",
	"system",
	"memavail",
	"memused",
	"totmem"
])

export class InfoFunctions extends SheetFunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		// The reference is no dependency (its formatting is read, which changes no value): its value is a recorded read.
		CELL: {
			method: "cell",
			parameters: [{ argumentType: FunctionArgumentType.STRING }, { argumentType: FunctionArgumentType.NOERROR, optionalArg: true }],
			doesNotNeedArgumentsToBeComputed: true,
			isDependentOnSheetStructureChange: true,
			isVolatile: true,
			vectorizationForbidden: true
		},
		INFO: { method: "info", parameters: [{ argumentType: FunctionArgumentType.STRING }], isVolatile: true }
	}

	// CELL(info_type, [reference]): about the reference's top-left cell, the formula's own without one (as LibreOffice
	// reads it; Excel takes the cell edited last).
	cell(ast: PluginCall, state: PluginState): unknown {
		const [typeArg, referenceArg, ...rest] = ast.args

		if (typeArg === undefined || rest.length > 0) return valueError()

		let kind = this.evaluateAst(typeArg, state)

		if (kind instanceof SimpleRangeValue) kind = kind.data[0]?.[0] ?? EmptyValue
		if (kind instanceof CellError) return kind
		if (typeof kind !== "string") return valueError()

		const address = referenceArg === undefined ? state.formulaAddress : this.addressOf(referenceArg, state)

		if (address instanceof CellError) return address

		const own =
			address.sheet === state.formulaAddress.sheet &&
			address.row === state.formulaAddress.row &&
			address.col === state.formulaAddress.col

		switch (kind.toLowerCase()) {
			case "address":
				return this.addressText(address, state.formulaAddress.sheet)
			case "col":
				return address.col + 1
			case "row":
				return address.row + 1
			case "filename":
				return this.fileName(address.sheet, state)
			case "contents": {
				const value = this.valueAt(address, own, state)

				return value === EmptyValue ? 0 : value
			}
			case "type": {
				const value = this.valueAt(address, own, state)

				if (value instanceof CellError && own) return "v"

				return value === EmptyValue ? "b" : typeof rawValue(value) === "string" ? "l" : "v"
			}
			case "prefix": {
				const value = this.valueAt(address, own, state)

				if (typeof rawValue(value) !== "string") return ""

				return prefixOf(cellFacts(address)?.horizontal)
			}
			case "format":
				return cellFormatCode(cellFacts(address)?.format ?? "General")
			case "color":
				return negativeColour(sections(cellFacts(address)?.format ?? "General")) ? 1 : 0
			case "parentheses":
				return positiveParentheses(sections(cellFacts(address)?.format ?? "General")[0] ?? "") ? 1 : 0
			case "protect":
				return cellFacts(address)?.locked === false ? 0 : 1
			case "width": {
				const facts = cellFacts(address)

				return facts === null ? naError() : Math.round(facts.width)
			}
			default:
				return valueError()
		}
	}

	// INFO(type_text): numfile the workbook's sheets, origin the Lotus-style "$A:$A$1", recalc the calculation mode,
	// system "mac" or "pcdos"; #N/A for what the workbook cannot tell, #VALUE! for no info type.
	info(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(ast.args, state, this.metadata("INFO"), (text: string) => {
			const kind = text.toLowerCase()

			if (!INFO_TYPES.has(kind)) return valueError()

			switch (kind) {
				case "numfile":
					recordSheetReader(state.formulaVertex)

					return this.dependencyGraph.sheetMapping.numberOfSheets()
				case "origin":
					return "$A:$A$1"
				case "recalc":
					return recalcManual() ? "Manual" : "Automatic"
				case "system":
					return /mac/i.test(globalThis.navigator?.platform ?? "") ? "mac" : "pcdos"
				default:
					return naError()
			}
		})
	}

	// The top-left cell of a reference argument: a cell's or block's read from its syntax, any other evaluated.
	private addressOf(ast: PluginAst, state: PluginState): SimpleCellAddress | CellError {
		const node = unwrap(ast) as PluginAst & {
			reference?: { toSimpleCellAddress(base: SimpleCellAddress): SimpleCellAddress }
			start?: { toSimpleCellAddress(base: SimpleCellAddress): SimpleCellAddress }
			end?: { toSimpleCellAddress(base: SimpleCellAddress): SimpleCellAddress }
		}
		let address: SimpleCellAddress | undefined

		if (node.type === ("CELL_REFERENCE" as PluginAst["type"]) && node.reference !== undefined)
			address = node.reference.toSimpleCellAddress(state.formulaAddress)
		else if (node.type === ("CELL_RANGE" as PluginAst["type"]) && node.start !== undefined && node.end !== undefined) {
			const start = node.start.toSimpleCellAddress(state.formulaAddress)
			const end = node.end.toSimpleCellAddress(state.formulaAddress)

			address = { sheet: start.sheet, row: Math.min(start.row, end.row), col: Math.min(start.col, end.col) }
		} else {
			// Unwrapped: evaluateAst gives a one-cell reference's value, no longer the reference.
			const value = (this.interpreter as unknown as RawEvaluation).evaluateAstWithoutPostprocessing(node, state)

			if (value instanceof CellError) return value
			if (!(value instanceof SimpleRangeValue) || value.range === undefined) return valueError()

			address = value.range.start
		}

		return address.row < 0 || address.col < 0 ? refError() : address
	}

	// A cell's value, recorded as read (a change to it calculates the CELL again). The formula's own cell is a circle.
	private valueAt(address: SimpleCellAddress, own: boolean, state: PluginState): unknown {
		if (own) return new CellError(ErrorType.CYCLE)

		recordRead(state.formulaAddress, {
			sheet: address.sheet,
			startRow: address.row,
			startCol: address.col,
			endRow: address.row,
			endCol: address.col
		})

		return this.dependencyGraph.getScalarValue(address)
	}

	// "$A$1" on the formula's sheet; another sheet's named first, after the file's name where it is known.
	private addressText(address: SimpleCellAddress, own: number): string {
		const cell = `$${columnName(address.col)}$${String(address.row + 1)}`

		if (address.sheet === own) return cell

		const sheet = this.dependencyGraph.sheetMapping.getSheetName(address.sheet) ?? ""
		const file = workbookFileName()
		const named = file === "" ? sheet : `[${file}]${sheet}`

		return `${sheetNameNeedsQuotes(sheet) || /[\s'[\]]/.test(file) ? `'${named.replaceAll("'", "''")}'` : named}!${cell}`
	}

	// "[Book.xlsx]Sheet1" (Excel's has the file's directory first, which a workbook here has none of); "" while the
	// workbook has no file name.
	private fileName(sheet: number, state: PluginState): string {
		recordSheetReader(state.formulaVertex)

		const file = workbookFileName()

		return file === "" ? "" : `[${file}]${this.dependencyGraph.sheetMapping.getSheetName(sheet) ?? ""}`
	}
}

function prefixOf(horizontal: string | undefined): string {
	switch (horizontal) {
		case "right":
			return '"'
		case "center":
		case "centerContinuous":
			return "^"
		case "fill":
			return "\\"
		default:
			return "'"
	}
}
