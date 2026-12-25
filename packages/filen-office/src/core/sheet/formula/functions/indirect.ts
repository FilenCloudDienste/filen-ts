import {
	CellError,
	EmptyValue,
	ErrorType,
	FunctionArgumentType,
	HyperFormula,
	SimpleRangeValue,
	type FunctionArgument,
	type FunctionMetadata,
	type FunctionPlugin,
	type ImplementedFunctions,
	type SimpleCellAddress
} from "hyperformula"
import { rangeAddresses } from "../../../ods/formula/toXlsx"
import { INDEX_REFERENCE_FUNCTION, OFFSET_FUNCTION, RANGE_FUNCTION } from "../../functions/engineNames"
import type { CellFacts } from "./info"
import { MAX_COLUMNS, MAX_ROWS } from "../../model/model"
import { MAX_ARRAY_CELLS, singleReference } from "../../refs/formulaRefs"
import {
	childrenOf,
	MAX_RANGE_CELLS,
	naError,
	refError,
	SheetFunctionPlugin,
	many,
	madeArray,
	unmodeledError,
	unwrap,
	valueError,
	wholeTail,
	type PluginAst,
	type PluginCall,
	type PluginRange,
	type PluginState,
	type PluginValue
} from "./plugin"

// INDIRECT(ref_text, [a1]) (support.microsoft.com "INDIRECT function"): the reference a text names, in A1 or R1C1
// style, a defined name's included. What it reads is known only once it has calculated, so the engine does not link
// it to its cells: each call records the cells it read (IndirectHost.read), and the engine running it calculates it
// again when one of them changes (formulaEngine.ts), as Excel recalculates it.

// A block of an engine sheet read by INDIRECT: rows and columns inclusive, MAX_ROWS (MAX_COLUMNS) as the end of a whole
// column (row).
export interface IndirectRead {
	readonly sheet: number
	readonly startRow: number
	readonly startCol: number
	readonly endRow: number
	readonly endCol: number
}

export interface IndirectHost {
	// The reference text a defined name stands for, the scope of the engine sheet `own` first, and the sheet it is read
	// on; undefined for no such name.
	name(name: string, own: number): { readonly text: string; readonly sheet: number } | undefined
	// The A1 reference text of a table (its data) or a structured reference (Sales[Amount]) read in the cell `formula`,
	// and the engine sheet it is read on; undefined for no such table, null where it cannot be told now.
	table?: (text: string, formula: SimpleCellAddress) => { readonly text: string; readonly sheet: number } | null | undefined
	// The cell `formula` reads `read` (each calculation reports all it reads, the first read replacing the last
	// calculation's); null as it starts calculating, so one that reads nothing (a sheet or name not there) is known
	// too, and calculated again when the sheets change.
	read(formula: SimpleCellAddress, read: IndirectRead | null): void
	// The formula of the cell `at` (an engine address) as the formula bar shows it, "=" first; null for a cell
	// without one (FORMULATEXT).
	formula(at: SimpleCellAddress): string | null
	// The workbook came from an .ods file: text LibreOffice reads as a reference in its Calc A1 syntax (Sheet.A1) is
	// read so too, where it is no A1 reference nor a defined name.
	calcA1(): boolean
	// Whether the workbook defines a name the engine was not given (one past what it reads): what reads it through
	// INDIRECT keeps its result rather than taking the name for missing.
	withheld(name: string): boolean
	// The formula cells whose last calculation recorded reads, with those reads.
	readers(): Iterable<IndirectReader>
	// The grid index of the engine sheet `id` (the engine keeps a sheet's id when sheets are inserted, removed or
	// moved); -1 for none.
	position(id: number): number
	// The formula vertex calculated SHEET or SHEETS, whose result changes when sheets are inserted, removed or moved.
	sheetReader(vertex: SheetReader): void
	// What CELL reads of the cell `at` (an engine address) besides its value; null where the workbook does not say.
	cell(at: SimpleCellAddress): CellFacts | null
	// The workbook's file name, "" without one (CELL("filename")).
	fileName(): string
	// Whether calculation is manual (INFO("recalc")).
	manual(): boolean
}

// A formula vertex of the engine's, as a function's calculation is handed it.
export type SheetReader = NonNullable<PluginState["formulaVertex"]>

// A formula cell that read cells the engine did not link it to, and what it read.
export interface IndirectReader {
	readonly address: SimpleCellAddress
	readonly reads: readonly IndirectRead[]
}

let host: IndirectHost | null = null

export function withIndirect<T>(next: IndirectHost | null, work: () => T): T {
	const previous = host

	host = next

	try {
		return work()
	} finally {
		host = previous
	}
}

// Records what the formula at `formula` read where the engine did not link it, for the engine running now.
export function recordRead(formula: SimpleCellAddress, read: IndirectRead): void {
	host?.read(formula, read)
}

// Runs work whose reads are given to `into` instead of recorded as the reading cells': a calculation of cells at values
// they do not hold (functions/table.ts).
export function readsInto<T>(into: (formula: SimpleCellAddress, read: IndirectRead) => void, work: () => T): T {
	const current = host

	if (current === null) return work()

	return withIndirect(
		{
			...current,
			read: (formula, read) => {
				if (read !== null) into(formula, read)
			}
		},
		work
	)
}

// The cells that read what the engine running now did not link them to; none outside one.
export function indirectReaders(): Iterable<IndirectReader> {
	return host === null ? [] : host.readers()
}

// Whether the workbook of the engine running now came from an .ods file (IndirectHost.calcA1); false outside one.
export function calcWorkbook(): boolean {
	return host !== null && host.calcA1()
}

// The 1-based grid position of the engine sheet `id`, for the engine running now; id + 1 outside one, where the engine's
// ids are its sheets' order.
export function sheetPosition(id: number): number {
	const position = host === null ? -1 : host.position(id)

	return (position < 0 ? id : position) + 1
}

// Records that the formula `vertex` (none for a formula calculated in no cell) read the sheets' order.
export function recordSheetReader(vertex: SheetReader | undefined): void {
	if (vertex !== undefined) host?.sheetReader(vertex)
}

// The formula at `at` as the user sees it, for the engine running now; null without one.
export function shownFormulaAt(at: SimpleCellAddress): string | null {
	return host === null ? null : host.formula(at)
}

// What CELL reads of a cell besides its value, for the engine running now; null outside one.
export function cellFacts(at: SimpleCellAddress): CellFacts | null {
	return host === null ? null : host.cell(at)
}

// The file name of the engine running now's workbook; "" outside one.
export function workbookFileName(): string {
	return host === null ? "" : host.fileName()
}

// Whether the engine running now calculates manually.
export function recalcManual(): boolean {
	return host !== null && host.manual()
}

// The engine's range of a block, or null before installIndirect.
export function cellRange(read: IndirectRead): PluginRange | null {
	return classes === null ? null : classes.cells(read.sheet, read.startRow, read.startCol, read.endRow, read.endCol)
}

// The calls whose reference's place alone is wanted (placeOnly).
let placed: ReadonlySet<PluginAst> = new Set()

// Runs work reading the reference `ast` gives for its place alone (ROW, ROWS, ISREF), not for what its cells hold: the
// INDIRECT, OFFSET and range operator calls it is read from record no cells as read, and find no circle in the formula's
// own cell. What they calculate their reference from is read as ever.
export function placeOnly<T>(ast: PluginAst, work: () => T): T {
	const previous = placed
	const calls = new Set<PluginAst>()

	placedCalls(ast, calls)
	placed = calls

	try {
		return work()
	} finally {
		placed = previous
	}
}

const CALL = "FUNCTION_CALL" as PluginAst["type"]

// The functions here giving a reference made as they calculate.
const MADE_REFERENCES: ReadonlySet<string> = new Set(["INDIRECT", OFFSET_FUNCTION, RANGE_FUNCTION])

// Whether `ast` calls INDIRECT, OFFSET or the range operator, as calculated here.
export function makesReference(ast: PluginAst): boolean {
	return ast.type === CALL && MADE_REFERENCES.has((ast as unknown as PluginCall).procedureName)
}

// The bound name an argument is (upper case), or null.
export function nameOf(ast: PluginAst | undefined): string | null {
	const node = ast === undefined ? undefined : unwrap(ast)

	return node?.type === ("NAMED_EXPRESSION" as PluginAst["type"]) && "expressionName" in node ? node.expressionName.toUpperCase() : null
}

// The functions reading a reference for its place alone.
const PLACE_READERS: ReadonlySet<string> = new Set(["ROW", "COLUMN", "ROWS", "COLUMNS", "ISREF"])

const placeNames = new WeakMap<PluginAst, boolean>()

// Whether what LET binds its name at `index` to is a call of MADE_REFERENCES read for its place alone, wherever the name
// stands: told from the syntax, once for each.
export function boundForPlace(args: readonly PluginAst[], index: number): boolean {
	const value = args[index + 1]

	if (value === undefined || !makesReference(unwrap(value))) return false

	let known = placeNames.get(value)

	if (known === undefined) {
		const name = nameOf(args[index])
		const stack = args.slice(index + 2)

		known = true

		for (let node = stack.pop(); node !== undefined && known; node = stack.pop()) {
			const call = node as unknown as PluginCall

			if (nameOf(node) === name) known = false
			else if (!(PLACE_READERS.has(call.procedureName) && call.args.length === 1 && nameOf(call.args[0]) === name))
				stack.push(...childrenOf(node))
		}

		placeNames.set(value, known)
	}

	return known
}

// The calls of MADE_REFERENCES the reference of `ast` is read from, through the functions giving one of their arguments
// (plugin.ts referenceArea).
function placedCalls(ast: PluginAst | undefined, into: Set<PluginAst>): void {
	const node = ast === undefined ? undefined : unwrap(ast)

	if (node?.type !== CALL) return

	const { args, procedureName } = node as unknown as PluginCall

	if (MADE_REFERENCES.has(procedureName)) into.add(node)

	switch (procedureName) {
		case OFFSET_FUNCTION:
			placedCalls(args[0], into)
			break
		case RANGE_FUNCTION:
			for (const arg of args) placedCalls(arg, into)
			break
		// Read by its value but where it is such a call itself.
		case "INDEX":
		case INDEX_REFERENCE_FUNCTION:
			if (args[0] !== undefined && makesReference(unwrap(args[0]))) placedCalls(args[0], into)
			break
		case "IF":
		case "CHOOSE":
			for (const arg of args.slice(1)) placedCalls(arg, into)
			break
		case "IFS":
			args.forEach((arg, index) => index % 2 === 1 && placedCalls(arg, into))
			break
		case "SWITCH":
			args.forEach((arg, index) => index > 0 && (index % 2 === 0 || index === args.length - 1) && placedCalls(arg, into))
			break
		case "XLOOKUP":
			placedCalls(args[2], into)
			placedCalls(args[3], into)
			break
		// Its result, a name it gives followed to what that is bound to.
		case "LET": {
			let at = args.length - 1

			for (let index = at - 2; index >= 0; index -= 2)
				if (nameOf(args[at]) !== null && nameOf(args[at]) === nameOf(args[index])) at = index + 1

			placedCalls(args[at], into)
			break
		}
	}
}

// The references an array of shifts or texts gives, a row and column of them for each of the array's.
export type ReferenceArray = readonly (readonly PluginValue[])[]

// The call whose references are taken one by one (referencesOf), and those it gave.
let taking: { readonly call: PluginAst; given: ReferenceArray | null } | null = null

// What `work`, calculating the call `call`, gives: where that is an OFFSET or INDIRECT given an array of shifts or texts,
// the reference each gives. Anywhere else such a call is not calculated (unmodeledError).
export function referencesOf(call: PluginAst, work: () => PluginValue): PluginValue | ReferenceArray {
	const previous = taking
	const own: { readonly call: PluginAst; given: ReferenceArray | null } = { call, given: null }

	taking = own

	try {
		const value = work()

		return own.given ?? value
	} finally {
		taking = previous
	}
}

// The cells of an area (plugin.ts referenceArea) as a reference, a single one's too; null for an area of another size, an
// error and none.
export function areaReference(
	area: IndirectRead | CellError | null,
	height: number,
	width: number,
	graph: FunctionPlugin["dependencyGraph"]
): SimpleRangeValue | null {
	if (area === null || area instanceof CellError) return null
	if (area.endRow - area.startRow + 1 !== height || area.endCol - area.startCol + 1 !== width) return null

	const range = cellRange(area)

	return range === null ? null : SimpleRangeValue.onlyRange(range, graph)
}

// The engine's range classes, which it does not export: found from a throwaway engine's ranges once.
interface RangeClasses {
	readonly cells: (sheet: number, startRow: number, startCol: number, endRow: number, endCol: number) => PluginRange
	readonly cols: (sheet: number, start: number, end: number) => PluginRange
	readonly rows: (sheet: number, start: number, end: number) => PluginRange
}

let classes: RangeClasses | null = null

// What a formula cell not calculated yet gives where INDIRECT led to it: the engine, which never linked the two, would
// fail the whole calculation. The INDIRECT is calculated again once that cell has (formulaEngine.ts followIndirect).
export const PENDING = "#FILEN.PENDING"

// Finds the engine's range classes, and makes a formula cell not yet calculated read as PENDING. Once, before the first
// engine is built.
export function installIndirect(licenseKey: string): void {
	if (classes !== null) return

	const probe = HyperFormula.buildFromArray([["=SUM(A3:B4)", "=SUM(C:C)", "=SUM(5:5)", "=SEQUENCE(2)"]], { licenseKey })

	try {
		const graph = probe.dependencyGraph

		for (const col of [0, 3]) {
			const vertex = graph.addressMapping.getCell({ sheet: 0, row: 0, col }) as
				| { getCellValue?: unknown; isComputed?: () => boolean }
				| undefined
			const prototype = vertex === undefined ? undefined : (Object.getPrototypeOf(vertex) as { getCellValue?: unknown })
			const read = prototype?.getCellValue

			if (prototype === undefined || typeof read !== "function") throw new Error("spreadsheet: no formula vertex")

			const original = read as (this: { isComputed(): boolean }) => unknown

			prototype.getCellValue = function (this: { isComputed(): boolean }) {
				return this.isComputed() ? original.call(this) : new CellError(ErrorType.ERROR, PENDING)
			}
		}

		const finite = graph.getRange({ sheet: 0, row: 2, col: 0 }, { sheet: 0, row: 3, col: 1 })?.range
		let column: PluginRange | undefined
		let row: PluginRange | undefined

		for (const vertex of graph.graph.getInfiniteRanges()) {
			const range = (vertex as { range?: PluginRange }).range

			if (range === undefined) continue
			if (range.end.row === Number.POSITIVE_INFINITY) column = range
			else row = range
		}

		if (finite === undefined || column === undefined || row === undefined) throw new Error("spreadsheet: no range classes")

		type Cells = new (start: SimpleCellAddress, end: SimpleCellAddress) => PluginRange
		type Axis = new (sheet: number, start: number, end: number) => PluginRange

		const Cells = finite.constructor as Cells
		const Cols = column.constructor as Axis
		const Rows = row.constructor as Axis

		classes = {
			cells: (sheet, startRow, startCol, endRow, endCol) =>
				new Cells({ sheet, row: startRow, col: startCol }, { sheet, row: endRow, col: endCol }),
			cols: (sheet, start, end) => new Cols(sheet, start, end),
			rows: (sheet, start, end) => new Rows(sheet, start, end)
		}
	} finally {
		probe.destroy()
	}
}

// A block of a sheet as text names it, 0-based, or null.
interface Block {
	readonly sheet: string | null
	readonly kind: "cell" | "cols" | "rows"
	readonly startRow: number
	readonly startCol: number
	readonly endRow: number
	readonly endCol: number
}

const R1C1_PART = /^(?:R(\[-?\d+\]|\d+)?)?(?:C(\[-?\d+\]|\d+)?)?$/i

// One R1C1 coordinate: absolute (R3), relative (R[-1]) or the formula's own (R). Null past the grid.
function coordinate(text: string | undefined, own: number, limit: number): number | null {
	if (text === undefined || text === "") return own

	const value = text.startsWith("[") ? own + Number(text.slice(1, -1)) : Number(text) - 1

	return Number.isInteger(value) && value >= 0 && value < limit ? value : null
}

// An R1C1 reference (R2C3, R[-1]C, R1:R3, C[2], R1C1:R2C2) relative to the formula's cell.
function r1c1Block(text: string, row: number, col: number): Block | null {
	let sheet: string | null = null
	let rest = text
	const bang = text.lastIndexOf("!")

	if (bang >= 0) {
		const prefix = text.slice(0, bang)

		sheet = prefix.startsWith("'") && prefix.endsWith("'") && prefix.length >= 2 ? prefix.slice(1, -1).replaceAll("''", "'") : prefix
		rest = text.slice(bang + 1)

		if (sheet === "") return null
	}

	const pieces = rest.split(":")

	if (pieces.length > 2 || pieces.some(piece => piece === "")) return null

	const read = pieces.map(piece => {
		const match = R1C1_PART.exec(piece)

		if (match === null) return null

		const hasRow = /^R/i.test(piece)
		const hasCol = /C/i.test(piece.replace(/^R(\[-?\d+\]|\d+)?/i, ""))

		return {
			hasRow,
			hasCol,
			row: hasRow ? coordinate(match[1], row, MAX_ROWS) : null,
			col: hasCol ? coordinate(match[2], col, MAX_COLUMNS) : null
		}
	})

	const first = read[0]
	const last = read[1] ?? first

	if (
		first === null ||
		first === undefined ||
		last === null ||
		last === undefined ||
		first.hasRow !== last.hasRow ||
		first.hasCol !== last.hasCol
	)
		return null

	if (first.hasRow && first.hasCol) {
		if (first.row === null || first.col === null || last.row === null || last.col === null) return null

		return {
			sheet,
			kind: "cell",
			startRow: Math.min(first.row, last.row),
			startCol: Math.min(first.col, last.col),
			endRow: Math.max(first.row, last.row),
			endCol: Math.max(first.col, last.col)
		}
	}

	if (first.hasRow) {
		if (first.row === null || last.row === null) return null

		return {
			sheet,
			kind: "rows",
			startRow: Math.min(first.row, last.row),
			endRow: Math.max(first.row, last.row),
			startCol: 0,
			endCol: 0
		}
	}

	if (first.col === null || last.col === null) return null

	return { sheet, kind: "cols", startCol: Math.min(first.col, last.col), endCol: Math.max(first.col, last.col), startRow: 0, endRow: 0 }
}

function a1Block(text: string): Block | null {
	const ref = singleReference(text)

	if (ref === null || ref.external || ref.lastSheet !== null || ref.area === null) return null

	const area = ref.area

	return {
		sheet: ref.sheet,
		kind: area.kind,
		startRow: Math.min(area.startRow, area.endRow),
		startCol: Math.min(area.startCol, area.endCol),
		endRow: Math.max(area.startRow, area.endRow),
		endCol: Math.max(area.startCol, area.endCol)
	}
}

// A reference in LibreOffice's Calc A1 syntax ($Sheet.$A$1, 'My Sheet'.A1:B2's ends each with the sheet), its
// default for text a reference is read from: as the file grammar's (ods/formula/toXlsx.ts) reads one.
function calcA1Block(text: string): Block | null {
	const translated = rangeAddresses(text)

	if ("refused" in translated || translated.parts.length !== 1) return null

	const [part] = translated.parts

	return part === undefined || part === "#REF!" ? null : a1Block(part)
}

// OFFSET's rows, cols, height and width, read after its reference.
const SHIFTS: FunctionArgument[] = [
	{ argumentType: FunctionArgumentType.NUMBER },
	{ argumentType: FunctionArgumentType.NUMBER },
	{ argumentType: FunctionArgumentType.NUMBER, optionalArg: true },
	{ argumentType: FunctionArgumentType.NUMBER, optionalArg: true }
]
const OFFSET_SHIFTS: FunctionMetadata = { method: "offset", parameters: SHIFTS }

// A defined name as INDIRECT reads one: letters, digits, "_", "\" and ".", starting with a letter, "_" or "\".
const NAME = /^(?:(?:'(?:[^']|'')+'|[^!'"]+)!)?[A-Za-z_\\À-￿][\w.\\À-￿]*$/

// The most times a defined name may lead to another name.
const MAX_NAMES = 16

// The value of an argument for a row and column of the arrays given with it: an array of one row (column) the same along
// it, #N/A past a shorter one's end.
function elementOf(value: PluginValue, row: number, col: number): PluginValue {
	if (!(value instanceof SimpleRangeValue)) return value

	const height = value.height()
	const width = value.width()

	if ((height > 1 && row >= height) || (width > 1 && col >= width)) return naError()

	return value.data[height === 1 ? 0 : row]?.[width === 1 ? 0 : col] ?? EmptyValue
}

// Whether a block of cells covers more than one range of a formula may (its every address, inclusive).
function tooMany(block: {
	readonly startRow: number
	readonly startCol: number
	readonly endRow: number
	readonly endCol: number
}): boolean {
	return (block.endRow - block.startRow + 1) * (block.endCol - block.startCol + 1) > MAX_RANGE_CELLS
}

// The block two blocks cover where they are its parts and nothing is missing: one beside the other over the same rows
// (columns), or overlapping there. Null otherwise.
function joined(a: IndirectRead, b: IndirectRead): IndirectRead | null {
	if (a.sheet !== b.sheet) return null

	const sameRows = a.startRow === b.startRow && a.endRow === b.endRow && a.startCol <= b.endCol + 1 && b.startCol <= a.endCol + 1
	const sameCols = a.startCol === b.startCol && a.endCol === b.endCol && a.startRow <= b.endRow + 1 && b.startRow <= a.endRow + 1

	if (!sameRows && !sameCols) return null

	return {
		sheet: a.sheet,
		startRow: Math.min(a.startRow, b.startRow),
		startCol: Math.min(a.startCol, b.startCol),
		endRow: Math.max(a.endRow, b.endRow),
		endCol: Math.max(a.endCol, b.endCol)
	}
}

// Adds a read to `reads`, joined with the last of them where the two are one block: a row of cells so grows into a line,
// and the lines into their block.
function join(reads: IndirectRead[], read: IndirectRead): void {
	let block = read

	for (let last = reads.at(-1); last !== undefined; last = reads.at(-1)) {
		const both = joined(last, block)

		if (both === null) break

		block = both
		reads.pop()
	}

	reads.push(block)
}

// Moved cells keep neither what these read nor that they read it (IndirectHost.read): each is calculated again at every
// inserted or deleted row or column.
export class IndirectFunctions extends SheetFunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		INDIRECT: {
			method: "indirect",
			parameters: [{ argumentType: FunctionArgumentType.STRING }, { argumentType: FunctionArgumentType.BOOLEAN, defaultValue: true }],
			isDependentOnSheetStructureChange: true
		},
		[OFFSET_FUNCTION]: {
			method: "offset",
			parameters: [{ argumentType: FunctionArgumentType.ANY }, ...SHIFTS],
			vectorizationForbidden: true,
			isDependentOnSheetStructureChange: true
		},
		[RANGE_FUNCTION]: {
			method: "range",
			parameters: [{ argumentType: FunctionArgumentType.ANY }, { argumentType: FunctionArgumentType.ANY }],
			vectorizationForbidden: true,
			isDependentOnSheetStructureChange: true
		}
	}

	// What `one` gives for the arguments, each calculated once. For an array of more than one value among them where arrays
	// are evaluated: `one` for each of its values where the reference of each is taken (referencesOf), else not calculated
	// (the engine lifts no function giving a reference). As the engine's runFunction otherwise.
	private references(
		ast: PluginCall,
		args: PluginAst[],
		state: PluginState,
		metadata: FunctionMetadata,
		one: Parameters<FunctionPlugin["runFunction"]>[3]
	): PluginValue {
		const parameters = metadata.parameters ?? []
		const given = this.evaluateArguments(args, state, metadata)
		const values = given.map(([value]) => value)
		const empty = given.map(([, , isEmpty]) => isEmpty)
		const required = values.map(() => false)

		if (!this.isNumberOfArgumentValuesValid(parameters, values.length)) return naError()
		if (metadata === OFFSET_SHIFTS && state.arraysFlag && values.some(many) && !madeArray()) return valueError()

		const [rows, cols] = state.arraysFlag ? this.calculateSizeOfVectorizedResultArray(values, parameters) : [1, 1]
		const calculate = (from: PluginValue[]) =>
			this.calculateSingleCellOfResultArray(state, from, parameters, required, empty, one, undefined) as PluginValue

		if (rows === 1 && cols === 1) return calculate(values)

		const taker = taking

		// A whole column's empty rest is not read (wholeRanges.ts): its shifts and texts are not known here.
		if (
			taker === null ||
			taker.call !== (ast as unknown as PluginAst) ||
			rows * cols > MAX_ARRAY_CELLS ||
			values.some(value => value instanceof SimpleRangeValue && wholeTail(value) > 0)
		)
			return unmodeledError()

		const references: PluginValue[][] = []
		const reads: IndirectRead[] = []
		let cells = 0

		// What adjoining references read is recorded as one block: a formula over 5,000 rows would record as many.
		readsInto(
			(_, read) => join(reads, read),
			() => {
				for (let row = 0; row < rows && cells <= MAX_RANGE_CELLS; row++) {
					const line: PluginValue[] = []

					for (let col = 0; col < cols && cells <= MAX_RANGE_CELLS; col++) {
						const reference = calculate(values.map(value => elementOf(value, row, col)))

						if (reference instanceof SimpleRangeValue) cells += reference.width() * reference.height()

						line.push(reference)
					}

					references.push(line)
				}
			}
		)

		for (const read of reads) recordRead(state.formulaAddress, read)

		if (cells > MAX_RANGE_CELLS) return unmodeledError()

		taker.given = references

		return EmptyValue
	}

	// Whether the formula's own cell is among the cells of `area`: a circle, as Excel finds it. A formula calculated in no
	// cell (one being typed, asked whether it gives an array) has none.
	private holdsOwn(area: IndirectRead, state: PluginState): boolean {
		const { sheet, row, col } = state.formulaAddress

		return (
			state.formulaVertex !== undefined &&
			area.sheet === sheet &&
			row >= area.startRow &&
			row <= area.endRow &&
			col >= area.startCol &&
			col <= area.endCol
		)
	}

	// The cells of `area` as a reference: #REF! off the grid, a circle where the formula's own cell is among them. What
	// it reads is recorded, the engine not linking the formula to it. `place`: its place alone is wanted (placeOnly).
	private reach(area: IndirectRead, state: PluginState, place: boolean): PluginValue {
		const made = classes

		if (made === null || area.startRow < 0 || area.startCol < 0 || area.endRow >= MAX_ROWS || area.endCol >= MAX_COLUMNS)
			return refError()

		if (!place && this.holdsOwn(area, state)) return new CellError(ErrorType.CYCLE)

		const columns = area.startRow === 0 && area.endRow === MAX_ROWS - 1
		const rows = area.startCol === 0 && area.endCol === MAX_COLUMNS - 1

		// A block of cells is read address by address, the sheet's empty ones too: one past what a literal range may
		// cover keeps the file's result (formulaEngine.ts unreadable). Whole columns and rows end with the sheet.
		if (!place && columns === rows && tooMany(area)) return unmodeledError()
		if (!place) host?.read(state.formulaAddress, area)

		const range =
			columns && !rows
				? made.cols(area.sheet, area.startCol, area.endCol)
				: rows && !columns
					? made.rows(area.sheet, area.startRow, area.endRow)
					: made.cells(area.sheet, area.startRow, area.startCol, area.endRow, area.endCol)

		return SimpleRangeValue.onlyRange(range, this.dependencyGraph)
	}

	// OFFSET(reference, rows, cols, [height], [width]) (support.microsoft.com "OFFSET function") where the engine cannot
	// resolve it as it parses: rows and cols moved by (a fraction cut off, an empty one 0), height and width the
	// reference's own where omitted or empty, negative ones reaching up and left of the moved cell (as Excel reads them,
	// though its page asks for positive ones). A result off the grid or a height or width of 0 is #REF!, a reference that
	// is none #VALUE!.
	offset(ast: PluginCall, state: PluginState): unknown {
		const [base, ...rest] = ast.args

		if (base === undefined) return valueError()

		host?.read(state.formulaAddress, null)

		const area = this.referenceArea(base, state)

		if (area instanceof CellError) return area
		if (area === null) return valueError()

		const place = placed.has(ast as unknown as PluginAst)
		const empty = (at: number) => rest[at]?.type === ("EMPTY" as PluginAst["type"])

		return this.references(ast, rest, state, OFFSET_SHIFTS, (rows: number, cols: number, height?: number, width?: number) => {
			const tall = height === undefined || empty(2) ? area.endRow - area.startRow + 1 : Math.trunc(height)
			const wide = width === undefined || empty(3) ? area.endCol - area.startCol + 1 : Math.trunc(width)

			if (tall === 0 || wide === 0) return refError()

			const row = area.startRow + Math.trunc(rows)
			const col = area.startCol + Math.trunc(cols)
			const endRow = row + tall - Math.sign(tall)
			const endCol = col + wide - Math.sign(wide)

			return this.reach(
				{
					sheet: area.sheet,
					startRow: Math.min(row, endRow),
					startCol: Math.min(col, endCol),
					endRow: Math.max(row, endRow),
					endCol: Math.max(col, endCol)
				},
				state,
				place
			)
		})
	}

	// The range operator (first:last) where an end is a function's reference (A1:INDEX(A:A,3)): the cells from one to
	// the other, on one sheet; #VALUE! for an end that is no reference.
	range(ast: PluginCall, state: PluginState): unknown {
		const [first, last] = ast.args

		if (first === undefined || last === undefined || ast.args.length !== 2) return valueError()

		host?.read(state.formulaAddress, null)

		const a = this.referenceArea(first, state)

		if (a instanceof CellError) return a

		const b = this.referenceArea(last, state)

		if (b instanceof CellError) return b
		if (a === null || b === null || a.sheet !== b.sheet) return valueError()

		return this.reach(
			{
				sheet: a.sheet,
				startRow: Math.min(a.startRow, b.startRow),
				startCol: Math.min(a.startCol, b.startCol),
				endRow: Math.max(a.endRow, b.endRow),
				endCol: Math.max(a.endCol, b.endCol)
			},
			state,
			placed.has(ast as unknown as PluginAst)
		)
	}

	// An engine sheet id by name (case-insensitive), or undefined.
	private sheetId(name: string): number | undefined {
		return this.dependencyGraph.sheetMapping.getSheetId(name)
	}

	indirect(ast: PluginCall, state: PluginState): unknown {
		host?.read(state.formulaAddress, null)

		const place = placed.has(ast as unknown as PluginAst)

		return this.references(ast, ast.args, state, this.metadata("INDIRECT"), (text: string, a1: boolean) =>
			this.named(text, a1, state, place)
		)
	}

	// The reference `text` names, in A1 style or (a1 false) R1C1; `place` as reach's.
	private named(text: string, a1: boolean, state: PluginState, place: boolean): PluginValue {
		const reading = host

		if (reading === null) return refError()

		const formula = state.formulaAddress
		let block: Block | null = null
		let own = formula.sheet
		let pending = text.trim()

		for (let hops = 0; hops <= MAX_NAMES && block === null; hops++) {
			block = a1 ? a1Block(pending) : r1c1Block(pending, formula.row, formula.col)

			if (block !== null || !NAME.test(pending)) break

			const bang = pending.lastIndexOf("!")
			const scope = bang < 0 ? own : this.sheetId(pending.slice(0, bang).replace(/^'|'$/g, "").replaceAll("''", "'"))

			if (scope === undefined) return refError()

			const bare = bang < 0 ? pending : pending.slice(bang + 1)
			const named = reading.name(bare, scope)

			if (named === undefined) {
				if (reading.withheld(bare)) return unmodeledError()

				break
			}

			// A name's own text is A1 style, whatever INDIRECT was asked for.
			a1 = true
			own = named.sheet
			pending = named.text.trim()
		}

		if (block === null && a1 && reading.calcA1()) block = calcA1Block(pending)

		if (block === null) {
			const table = reading.table?.(pending, formula)

			if (table === undefined) return refError()

			block = table === null ? null : a1Block(table.text)

			if (table === null || block === null) return unmodeledError()

			own = table.sheet
		}

		const sheet = block.sheet === null ? own : this.sheetId(block.sheet)
		const made = classes

		if (sheet === undefined || made === null) return refError()

		const read: IndirectRead = {
			sheet,
			startRow: block.kind === "cols" ? 0 : block.startRow,
			startCol: block.kind === "rows" ? 0 : block.startCol,
			endRow: block.kind === "cols" ? MAX_ROWS : block.endRow,
			endCol: block.kind === "rows" ? MAX_COLUMNS : block.endCol
		}

		if (!place) {
			if (this.holdsOwn(read, state)) return new CellError(ErrorType.CYCLE)
			if (block.kind === "cell" && tooMany(block)) return unmodeledError()

			reading.read(formula, read)
		}

		const range =
			block.kind === "cols"
				? made.cols(sheet, block.startCol, block.endCol)
				: block.kind === "rows"
					? made.rows(sheet, block.startRow, block.endRow)
					: made.cells(sheet, block.startRow, block.startCol, block.endRow, block.endCol)

		return SimpleRangeValue.onlyRange(range, this.dependencyGraph)
	}
}
