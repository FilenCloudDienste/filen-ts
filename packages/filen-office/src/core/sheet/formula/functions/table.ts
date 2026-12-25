import {
	CellError,
	EmptyValue,
	ErrorType,
	FunctionArgumentType,
	SimpleRangeValue,
	type ImplementedFunctions,
	type SimpleCellAddress
} from "hyperformula"
import { GOAL_SEEK_FUNCTION, MULTIPLE_OPERATIONS_FUNCTION, SPILL_FUNCTION, TABLE_FUNCTION } from "../../functions/engineNames"
import { cellKey, cellKeyCol, cellKeyRow, MAX_COLUMNS, MAX_ROWS } from "../../model/model"
import { displayedValue } from "../displayedPrecision"
import { valueSet } from "../exactSearch"
import { GOAL_SEEK_STEPS, seekGoal } from "../goalSeek"
import { isProvided, materialize } from "../providedCells"
import { indirectReaders, readsInto, recordRead, type IndirectRead, type IndirectReader } from "./indirect"
import {
	rawNumber,
	SheetFunctionPlugin,
	unmodeledError,
	unwrap,
	valueError,
	type PluginAst,
	type PluginCall,
	type PluginScalar,
	type PluginState
} from "./plugin"
import { spillSizeAt, unspilled } from "./spill"

// Data tables (support.microsoft.com "Calculate multiple results by using a data table"; ECMA-376 Part 1 §18.3.1.40,
// t="dataTable"): each cell of the table is what a formula cell gives with an input cell taking one of the table's
// values instead of its own, as LibreOffice's MULTIPLE.OPERATIONS calculates it. Here the formulas between the input
// cells and the formula cells (the cells the inputs reach that reach a formula cell) are calculated again in the
// engine's graph, case by case, with the input cells holding the case's values, and every one of them set back after:
// nothing the engine reports, keeps or undoes changes. What those formulas read besides, in any case, is recorded as
// the table's reads, so the table calculates again when any of it changes (formulaEngine.ts follows them as
// INDIRECT's), though the formula cells' own results stay as they were. Where a case's INDIRECT or OFFSET reads a cell
// the inputs reach that the cells were not known to read, the cases are calculated again with it read.
//
// A case the engine cannot calculate as Excel would gives the file's results (unmodeledError): the cells between
// the inputs and the formulas are on a circle, a dynamic array among them spills values a formula reads (spilled
// values are written after a calculation, not in it), an array formula of the engine's own is among them, or the
// table would take more than MAX_EVALUATIONS formula calculations.

// Formula calculations at most per calculation of a table, past which it keeps the file's results.
const MAX_EVALUATIONS = 4_000_000

// Reads of a block of at most this many cells are indexed cell by cell; larger ones are tried one by one.
const INDEXED_READ = 64

// Searches run again at most with what a case read unlinked (functions/indirect.ts) linked in.
const MAX_RELINKS = 16

// The address of no cell: a goal seek is calculated in none, so no cell's reads are its own.
const NOWHERE: SimpleCellAddress = { sheet: -1, row: -1, col: -1 }

type Vertex = object

type Formula = NonNullable<PluginState["formulaVertex"]>

// The graph's own arrays: the vertices by id, and each one's edges to the vertices that read it.
interface GraphArrays {
	readonly nodesSparseArray: readonly (Vertex | undefined)[]
	readonly edgesSparseArray: readonly (readonly number[] | undefined)[]
}

interface Range {
	readonly range: { addressInRange(address: SimpleCellAddress): boolean }
	clearCache(): void
}

interface Value {
	parsedValue: unknown
}

interface Indexed {
	readonly idInGraph?: number
}

// A cell given a case's values: its vertex, how it holds a value, and what it held.
interface Input {
	readonly address: SimpleCellAddress
	readonly vertex: Vertex
	readonly held: unknown
}

// The cells calculated again for each case, in the order they calculate (inputs left out), and what they read.
interface Cone {
	readonly order: Vertex[]
	readonly formulas: number
	readonly reads: IndirectRead[]
	// The cells walked to find it and the reads indexed for it, counted against MAX_EVALUATIONS with the formulas.
	readonly walked: number
	// Whether the formula at `reader` reading `read` reads a cell the inputs reach (inputs aside) it was not known to.
	unlinked(reader: SimpleCellAddress, read: IndirectRead): boolean
}

// The reads of each formula a case calculated, by reader and block.
type CaseReads = Map<string, { readonly address: SimpleCellAddress; readonly reads: Map<string, IndirectRead> }>

function isFormula(vertex: Vertex): vertex is Formula {
	return typeof (vertex as Partial<Formula>).getAddress === "function" && typeof (vertex as Partial<Formula>).setCellValue === "function"
}

// An array formula of the engine's own: its value is a block, held apart from the cell's.
function isArrayFormula(vertex: Vertex): boolean {
	return typeof (vertex as { getArrayCellValue?: unknown }).getArrayCellValue === "function"
}

function isRange(vertex: Vertex): vertex is Range {
	return typeof (vertex as Partial<Range>).clearCache === "function"
}

function isValue(vertex: Vertex): vertex is Value {
	return "parsedValue" in vertex
}

// A cell reference or block argument as its cells, row by row; null for any other argument.
function cellsOf(node: PluginAst | undefined, at: SimpleCellAddress): SimpleCellAddress[] | null {
	if (node === undefined) return null

	const ast = unwrap(node) as PluginAst & {
		reference?: { toSimpleCellAddress(base: SimpleCellAddress): SimpleCellAddress }
		start?: { toSimpleCellAddress(base: SimpleCellAddress): SimpleCellAddress }
		end?: { toSimpleCellAddress(base: SimpleCellAddress): SimpleCellAddress }
	}

	if (ast.type === ("CELL_REFERENCE" as PluginAst["type"]) && ast.reference !== undefined) return [ast.reference.toSimpleCellAddress(at)]
	if (ast.type !== ("CELL_RANGE" as PluginAst["type"]) || ast.start === undefined || ast.end === undefined) return null

	const start = ast.start.toSimpleCellAddress(at)
	const end = ast.end.toSimpleCellAddress(at)

	if (start.sheet !== end.sheet || (start.row !== end.row && start.col !== end.col)) return null

	const cells: SimpleCellAddress[] = []

	for (let row = Math.min(start.row, end.row); row <= Math.max(start.row, end.row); row++)
		for (let col = Math.min(start.col, end.col); col <= Math.max(start.col, end.col); col++)
			cells.push({ sheet: start.sheet, row, col })

	return cells
}

// Removes `vertex` from `list` past `from`, in place.
function spliceOut(list: Vertex[], from: number, vertex: Vertex): void {
	let kept = from

	for (let k = from; k < list.length; k++) if (list[k] !== vertex) list[kept++] = list[k] as Vertex

	list.length = kept
}

function readKey(read: IndirectRead): string {
	return `${String(read.sheet)}:${String(read.startRow)}:${String(read.startCol)}:${String(read.endRow)}:${String(read.endCol)}`
}

function addressKey(address: SimpleCellAddress): string {
	return `${String(address.sheet)}:${String(address.row)}:${String(address.col)}`
}

function blockOf(start: SimpleCellAddress, end: SimpleCellAddress): IndirectRead {
	return {
		sheet: start.sheet,
		startRow: start.row,
		startCol: start.col,
		endRow: Number.isFinite(end.row) ? end.row : MAX_ROWS,
		endCol: Number.isFinite(end.col) ? end.col : MAX_COLUMNS
	}
}

// The formula cells whose last calculation read cells the engine did not link them to, by what they read: a block of
// a few cells by each of its cells, a larger one as it is. Each reads the cells as a vertex of the graph would.
class Readers {
	private readonly cells = new Map<number, Map<number, Vertex[]>>()
	private readonly blocks: { readonly read: IndirectRead; readonly vertex: Vertex }[] = []
	// The reads indexed and the cells they were indexed by.
	size = 0

	constructor(
		graph: { getCell(address: SimpleCellAddress): Vertex | undefined },
		own: SimpleCellAddress,
		extra: readonly IndirectReader[]
	) {
		for (const entry of [...indirectReaders(), ...extra]) {
			const at = entry.address

			if (at.sheet === own.sheet && at.row === own.row && at.col === own.col) continue

			const vertex = graph.getCell(at)

			if (vertex === undefined) continue

			for (const read of entry.reads) {
				this.size++

				if ((read.endRow - read.startRow + 1) * (read.endCol - read.startCol + 1) > INDEXED_READ) {
					this.blocks.push({ read, vertex })

					continue
				}

				let sheet = this.cells.get(read.sheet)

				if (sheet === undefined) {
					sheet = new Map()
					this.cells.set(read.sheet, sheet)
				}

				for (let row = read.startRow; row <= read.endRow; row++)
					for (let col = read.startCol; col <= read.endCol; col++) {
						const key = cellKey(row, col)
						const known = sheet.get(key)

						this.size++

						if (known === undefined) sheet.set(key, [vertex])
						else known.push(vertex)
					}
			}
		}
	}

	get empty(): boolean {
		return this.cells.size === 0 && this.blocks.length === 0
	}

	// Each reader of the cell at `address` into `into`.
	of(address: SimpleCellAddress, into: Vertex[]): void {
		const known = this.cells.get(address.sheet)?.get(cellKey(address.row, address.col))

		if (known !== undefined) for (const vertex of known) into.push(vertex)

		for (const { read, vertex } of this.blocks)
			if (
				read.sheet === address.sheet &&
				address.row >= read.startRow &&
				address.row <= read.endRow &&
				address.col >= read.startCol &&
				address.col <= read.endCol
			)
				into.push(vertex)
	}
}

export class TableFunctions extends SheetFunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		[TABLE_FUNCTION]: {
			method: "table",
			parameters: [{ argumentType: FunctionArgumentType.ANY }],
			repeatLastArgs: 1,
			vectorizationForbidden: true,
			isDependentOnSheetStructureChange: true
		},
		[MULTIPLE_OPERATIONS_FUNCTION]: {
			method: "multipleOperations",
			parameters: [{ argumentType: FunctionArgumentType.ANY }],
			repeatLastArgs: 1,
			vectorizationForbidden: true,
			isDependentOnSheetStructureChange: true
		},
		[GOAL_SEEK_FUNCTION]: {
			method: "goalSeek",
			parameters: [{ argumentType: FunctionArgumentType.ANY }],
			repeatLastArgs: 1,
			vectorizationForbidden: true
		}
	}

	// FILEN.GOALSEEK(formula, target, input) (engineNames.ts), calculated in no cell: the formula cell's result with the
	// input cell taking the values the search (goalSeek.ts) tries, each case calculated as a data table's is and
	// everything set back after.
	goalSeek(ast: PluginCall, state: PluginState): unknown {
		const [formulaArg, targetArg, inputArg, ...rest] = ast.args
		const at = state.formulaAddress
		const formulas = cellsOf(formulaArg, at)
		const input = cellsOf(inputArg, at)

		if (rest.length > 0 || targetArg === undefined || formulas?.length !== 1 || input?.length !== 1) return new CellError(ErrorType.REF)

		const target = rawNumber(this.evaluateAst(targetArg, state) as PluginScalar)

		if (target === undefined) return valueError()

		const graph = this.dependencyGraph
		const formula = formulas[0] as SimpleCellAddress
		const inputs = [input[0] as SimpleCellAddress]
		const startValue = graph.getScalarValue(inputs[0] as SimpleCellAddress)
		const start = startValue === EmptyValue ? 0 : rawNumber(startValue)

		if (start === undefined) return valueError()

		materialize(graph, inputs)

		const vertex = graph.addressMapping.getCell(inputs[0] as SimpleCellAddress)
		const given: (Input | undefined)[] = [
			vertex === undefined
				? undefined
				: {
						address: inputs[0] as SimpleCellAddress,
						vertex,
						held: isValue(vertex) ? vertex.parsedValue : isFormula(vertex) ? vertex.valueOrUndef() : undefined
					}
		]
		const extra: IndirectReader[] = []

		for (let pass = 0; pass < MAX_RELINKS; pass++) {
			const cone = this.cone(NOWHERE, undefined, inputs, formulas, extra)

			if (cone === null) return unmodeledError()

			const steps = Math.min(GOAL_SEEK_STEPS, Math.floor(MAX_EVALUATIONS / Math.max(1, cone.formulas)))
			const found: CaseReads = new Map()
			const into = (reader: SimpleCellAddress, read: IndirectRead): void => {
				const key = addressKey(reader)
				let entry = found.get(key)

				if (entry === undefined) {
					entry = { address: reader, reads: new Map() }
					found.set(key, entry)
				}

				entry.reads.set(readKey(read), read)
			}
			const saved = cone.order.map(node => (isFormula(node) ? node.valueOrUndef() : undefined))
			let solved: ReturnType<typeof seekGoal>

			try {
				solved = readsInto(into, () =>
					unspilled(() =>
						seekGoal(
							value => {
								this.give(given, 0, value)
								this.calculate(cone.order)

								const result = graph.getScalarValue(formula)

								return result instanceof CellError ? null : (rawNumber(result === EmptyValue ? 0 : result) ?? null)
							},
							start,
							target,
							steps
						)
					)
				)
			} finally {
				this.restore(cone.order, saved, given)
			}

			let relinked = false

			for (const { address, reads } of found.values()) {
				const missed = [...reads.values()].filter(read => cone.unlinked(address, read))

				if (missed.length === 0) continue

				extra.push({ address, reads: missed })
				relinked = true
			}

			if (relinked) continue
			if (solved === null) return new CellError(ErrorType.NA)

			return SimpleRangeValue.onlyValues([[solved.found ? 1 : 0, solved.input, solved.result]])
		}

		return unmodeledError()
	}

	table(ast: PluginCall, state: PluginState): unknown {
		const [modeArg, ...args] = ast.args
		const mode = modeArg === undefined ? undefined : (unwrap(modeArg) as PluginAst & { value?: unknown }).value

		return mode === 0 || mode === 1 || mode === 2 ? this.tabulate(mode, args, state) : new CellError(ErrorType.REF)
	}

	// FILEN.MULTIPLEOPERATIONS(formula, input, value, [input2, value2]) (engineNames.ts): a data table of one case, every
	// argument a single cell.
	multipleOperations(ast: PluginCall, state: PluginState): unknown {
		const args = ast.args
		const at = state.formulaAddress

		if ((args.length !== 3 && args.length !== 5) || args.some(arg => cellsOf(arg, at)?.length !== 1))
			return new CellError(ErrorType.REF)

		return this.tabulate(args.length === 5 ? 2 : 0, args, state)
	}

	// A data table's cells (mode as FILEN.TABLE's) from its arguments after the mode.
	private tabulate(mode: 0 | 1 | 2, args: readonly PluginAst[], state: PluginState): unknown {
		const [formulasArg, inputArg, valuesArg, input2Arg, values2Arg] = args
		const at = state.formulaAddress
		const twoD = mode === 2
		const formulas = cellsOf(formulasArg, at)
		const input = cellsOf(inputArg, at)
		const values = cellsOf(valuesArg, at)
		const input2 = twoD ? cellsOf(input2Arg, at) : null
		const values2 = twoD ? cellsOf(values2Arg, at) : null

		if (
			args.length !== (twoD ? 5 : 3) ||
			formulas === null ||
			input?.length !== 1 ||
			values === null ||
			(twoD && (formulas.length !== 1 || input2?.length !== 1 || values2 === null))
		)
			return new CellError(ErrorType.REF)

		const graph = this.dependencyGraph
		const rows = twoD ? (values2?.length ?? 0) : mode === 0 ? values.length : formulas.length
		const cols = twoD ? values.length : mode === 0 ? formulas.length : values.length
		// The values the inputs take, read before any of them is given one.
		const taken = values.map(address => graph.getScalarValue(address))
		const taken2 = (values2 ?? []).map(address => graph.getScalarValue(address))
		const inputs: SimpleCellAddress[] = [input[0] as SimpleCellAddress]

		if (twoD) inputs.push((input2 as SimpleCellAddress[])[0] as SimpleCellAddress)

		// An input held apart (providedCells.ts) is given values through a vertex of its own.
		materialize(graph, inputs)

		const cases = twoD ? rows * cols : mode === 0 ? rows : cols
		const out: PluginScalar[][] = Array.from({ length: rows }, () => new Array<PluginScalar>(cols).fill(0))
		// By input; undefined for a cell without a vertex, which nothing reads (cone found it so).
		const given = inputs.map((address): Input | undefined => {
			const vertex = graph.addressMapping.getCell(address)

			return vertex === undefined
				? undefined
				: { address, vertex, held: isValue(vertex) ? vertex.parsedValue : isFormula(vertex) ? vertex.valueOrUndef() : undefined }
		})

		const result = (address: SimpleCellAddress): PluginScalar => {
			const value = graph.getScalarValue(address)

			return value === EmptyValue ? 0 : value
		}

		// What the cases' formulas read and the cells were not known to read, linked in the next pass.
		const extra: IndirectReader[] = []
		let spent = 0

		for (;;) {
			const cone = this.cone(at, state.formulaVertex, inputs, formulas, extra)

			if (cone === null) return unmodeledError()

			// Each pass walks what the inputs reach and indexes every reader again: a chain of reads found one per pass
			// is paid for pass by pass.
			spent += cases * cone.formulas + cone.walked

			if (spent > MAX_EVALUATIONS) return unmodeledError()

			const found: CaseReads = new Map()
			const into = (formula: SimpleCellAddress, read: IndirectRead): void => {
				const key = addressKey(formula)
				let reader = found.get(key)

				if (reader === undefined) {
					reader = { address: formula, reads: new Map() }
					found.set(key, reader)
				}

				const block = readKey(read)

				if (!reader.reads.has(block)) reader.reads.set(block, read)
			}
			const saved = cone.order.map(vertex => (isFormula(vertex) ? vertex.valueOrUndef() : undefined))

			try {
				readsInto(into, () =>
					unspilled(() => {
						for (let k = 0; k < cases; k++) {
							const row = twoD ? Math.floor(k / cols) : mode === 0 ? k : 0
							const col = twoD ? k % cols : mode === 0 ? 0 : k

							this.give(given, 0, (twoD ? taken[col] : taken[k]) ?? EmptyValue)

							if (twoD) this.give(given, 1, taken2[row] ?? EmptyValue)

							this.calculate(cone.order)

							if (twoD) (out[row] as PluginScalar[])[col] = result(formulas[0] as SimpleCellAddress)
							else if (mode === 0)
								for (let j = 0; j < cols; j++) (out[k] as PluginScalar[])[j] = result(formulas[j] as SimpleCellAddress)
							else for (let i = 0; i < rows; i++) (out[i] as PluginScalar[])[k] = result(formulas[i] as SimpleCellAddress)
						}
					})
				)
			} finally {
				this.restore(cone.order, saved, given)
			}

			let relinked = false

			for (const { address, reads } of found.values()) {
				const missed = [...reads.values()].filter(read => cone.unlinked(address, read))

				if (missed.length === 0) continue

				extra.push({ address, reads: missed })
				relinked = true
			}

			if (relinked) continue

			const recorded = new Set<string>()

			for (const read of cone.reads) {
				recorded.add(readKey(read))
				recordRead(at, read)
			}

			for (const { reads } of found.values())
				for (const [key, read] of reads) {
					if (recorded.has(key)) continue

					recorded.add(key)
					recordRead(at, read)
				}

			break
		}

		return rows === 1 && cols === 1 ? (out[0]?.[0] ?? 0) : SimpleRangeValue.onlyValues(out)
	}

	// The cells between the inputs and the formula cells, in the order they calculate, with what they read; null where
	// a case cannot be calculated here.
	private cone(
		at: SimpleCellAddress,
		own: Vertex | undefined,
		inputs: readonly SimpleCellAddress[],
		formulas: readonly SimpleCellAddress[],
		extra: readonly IndirectReader[]
	): Cone | null {
		const graph = this.dependencyGraph
		const arrays = graph.graph as unknown as GraphArrays
		const service = graph.lazilyTransformingAstService
		const results = new Set<Vertex>()

		for (const address of formulas) {
			const vertex = graph.addressMapping.getCell(address)

			if (vertex !== undefined) results.add(vertex)
		}

		// Cells of known address that are no formula: the inputs and what dynamic arrays spill over.
		const placed = new Map<Vertex, SimpleCellAddress>()
		// The dynamic array each spilled cell is one of.
		const spilledBy = new Map<Vertex, Vertex>()
		const seeds: Vertex[] = []

		for (const address of inputs) {
			const vertex = graph.addressMapping.getCell(address)

			if (vertex !== undefined && isArrayFormula(vertex)) return null

			// An empty cell is linked to the blocks the engine joins to stored cells alone (whole columns, large blocks)
			// only once written: those reading its address read it all the same.
			if (vertex === undefined || (!isValue(vertex) && !isFormula(vertex))) {
				for (const range of graph.rangeMapping.rangesInSheet(address.sheet))
					if (range.range.addressInRange(address)) seeds.push(range)
			}

			if (vertex === undefined) continue

			placed.set(vertex, address)
			seeds.push(vertex)
		}

		const inputVertices = new Set(placed.keys())
		const readers = new Readers(graph.addressMapping, at, extra)
		const addressOf = (vertex: Vertex): SimpleCellAddress | undefined =>
			isFormula(vertex) ? vertex.getAddress(service) : placed.get(vertex)

		// What reads a cell: the graph's edges, the cells that read it unlinked, and for a dynamic array the cells it
		// spills over.
		const next = (vertex: Vertex): Vertex[] => {
			const out: Vertex[] = []
			const id = (vertex as Indexed).idInGraph
			const edges = id === undefined ? undefined : arrays.edgesSparseArray[id]

			if (edges !== undefined)
				for (const edge of edges) {
					const node = arrays.nodesSparseArray[edge]

					if (node !== undefined) out.push(node)
				}

			const address = isRange(vertex) ? undefined : addressOf(vertex)

			if (address === undefined) return out

			// A dynamic array reads its own cell and those it spills over: no input of it.
			if (!readers.empty) {
				const from = out.length

				readers.of(address, out)
				spliceOut(out, from, spilledBy.get(vertex) ?? vertex)
			}

			if (isFormula(vertex) && this.spills(vertex)) {
				const size = spillSizeAt(address)

				for (let row = 0; row < (size?.rows ?? 0); row++)
					for (let col = 0; col < (size?.cols ?? 0); col++) {
						if (row === 0 && col === 0) continue

						const cell = { sheet: address.sheet, row: address.row + row, col: address.col + col }

						// A spilled value held apart is a cell of its own here (one stand-in serves them all).
						if (isProvided(graph.addressMapping.getCell(cell))) materialize(graph, [cell])

						const spilled = graph.addressMapping.getCell(cell)

						if (spilled === undefined) continue

						placed.set(spilled, cell)
						spilledBy.set(spilled, vertex)
						out.push(spilled)
					}
			}

			return out
		}

		// Depth first from the inputs: each cell finished after all it reaches, so the reverse of the finishing order is
		// one the cells calculate in. A cell reaching a formula cell is in the cone.
		const finished: Vertex[] = []
		const relevant = new Set<Vertex>()
		const seen = new Set<Vertex>()
		const open = new Set<Vertex>()
		const stack: { vertex: Vertex; next: Vertex[]; at: number }[] = []

		for (const seed of seeds) {
			if (seen.has(seed)) continue

			seen.add(seed)
			open.add(seed)
			stack.push({ vertex: seed, next: next(seed), at: 0 })

			while (stack.length > 0) {
				const frame = stack[stack.length - 1] as (typeof stack)[number]

				if (frame.at < frame.next.length) {
					const child = frame.next[frame.at++] as Vertex

					// The table itself: what reads it is no input of its formulas (Excel refuses a table they read).
					if (child === own) continue
					// A circle: no calculation in one pass gives its values.
					if (open.has(child)) return null
					if (seen.has(child)) continue

					seen.add(child)
					open.add(child)
					stack.push({ vertex: child, next: next(child), at: 0 })

					continue
				}

				stack.pop()
				open.delete(frame.vertex)
				finished.push(frame.vertex)

				if (results.has(frame.vertex) || frame.next.some(child => relevant.has(child))) relevant.add(frame.vertex)
			}
		}

		const order: Vertex[] = []
		let count = 0
		const reads = new Map<string, IndirectRead>()
		const read = (block: IndirectRead): void => {
			const key = readKey(block)

			if (!reads.has(key)) reads.set(key, block)
		}
		const named = new Set<Vertex>()
		// What a formula reads as the graph links it, a defined name by what it reads in turn.
		const precedents = (vertex: Vertex): void => {
			for (const dependency of graph.dependencyQueryAddresses(vertex as Parameters<typeof graph.dependencyQueryAddresses>[0])) {
				if ("start" in dependency) {
					read(blockOf(dependency.start, dependency.end))

					continue
				}

				if (dependency.sheet >= 0) {
					read(blockOf(dependency, dependency))

					continue
				}

				const name = graph.addressMapping.getCell(dependency)

				if (name === undefined || named.has(name)) continue

				named.add(name)
				precedents(name)
			}
		}
		const dynamic = new Map<Vertex, readonly IndirectRead[]>()

		if (!readers.empty)
			for (const entry of indirectReaders()) {
				const vertex = graph.addressMapping.getCell(entry.address)

				if (vertex !== undefined) dynamic.set(vertex, entry.reads)
			}

		for (let k = finished.length - 1; k >= 0; k--) {
			const vertex = finished[k] as Vertex

			if (!relevant.has(vertex) || inputVertices.has(vertex)) continue
			// What a dynamic array spills is written after a calculation, and an array of the engine's own holds a block.
			if (isFormula(vertex) && (isArrayFormula(vertex) || this.spills(vertex))) return null

			order.push(vertex)

			if (!isFormula(vertex)) continue

			count++
			precedents(vertex)

			for (const block of dynamic.get(vertex) ?? []) read(block)
		}

		// The cells the inputs reach (inputs aside), by sheet and cellKey: made once a case's reads are checked.
		let reached: Map<number, Map<number, Vertex>> | null = null
		const reachedCells = (): Map<number, Map<number, Vertex>> => {
			if (reached !== null) return reached

			reached = new Map()

			for (const vertex of seen) {
				if (isRange(vertex) || inputVertices.has(vertex)) continue

				const address = addressOf(vertex)

				if (address === undefined) continue

				let cells = reached.get(address.sheet)

				if (cells === undefined) {
					cells = new Map()
					reached.set(address.sheet, cells)
				}

				cells.set(cellKey(address.row, address.col), vertex)
			}

			return reached
		}
		const unlinked = (reader: SimpleCellAddress, block: IndirectRead): boolean => {
			const vertex = graph.addressMapping.getCell(reader)
			const cells = reachedCells().get(block.sheet)

			if (vertex === undefined || cells === undefined) return false

			const missed = (cell: Vertex): boolean => cell !== vertex && !next(cell).includes(vertex)

			if ((block.endRow - block.startRow + 1) * (block.endCol - block.startCol + 1) <= Math.max(INDEXED_READ, cells.size)) {
				for (let row = block.startRow; row <= block.endRow; row++)
					for (let col = block.startCol; col <= block.endCol; col++) {
						const cell = cells.get(cellKey(row, col))

						if (cell !== undefined && missed(cell)) return true
					}

				return false
			}

			for (const [key, cell] of cells) {
				const row = cellKeyRow(key)
				const col = cellKeyCol(key)

				if (row >= block.startRow && row <= block.endRow && col >= block.startCol && col <= block.endCol && missed(cell))
					return true
			}

			return false
		}

		return { order, formulas: count, reads: [...reads.values()], walked: seen.size + readers.size, unlinked }
	}

	// Whether a formula is a dynamic array's (FILEN.SPILL), which spills its values over the cells beside it.
	private spills(vertex: Formula): boolean {
		const ast = unwrap(vertex.getFormula(this.dependencyGraph.lazilyTransformingAstService) as PluginAst) as PluginAst & {
			procedureName?: string
		}

		return ast.procedureName === SPILL_FUNCTION
	}

	// The input at `index` takes `value`.
	private give(inputs: readonly (Input | undefined)[], index: number, value: unknown): void {
		const input = inputs[index]

		if (input === undefined) return

		const vertex = input.vertex
		const previous = this.dependencyGraph.getCellValue(input.address)

		if (isValue(vertex)) vertex.parsedValue = value
		else if (isFormula(vertex)) vertex.setCellValue(value as Parameters<Formula["setCellValue"]>[0])
		else Object.defineProperty(vertex, "getCellValue", { value: () => value, configurable: true, writable: true })

		if (previous !== value) valueSet(this.dependencyGraph, input.address, value, previous)
	}

	// Calculates the cone's cells in order: a formula as the engine's evaluator does (under precision as displayed, rounded
	// as its cell shows it), a block's kept results dropped.
	private calculate(order: readonly Vertex[]): void {
		const graph = this.dependencyGraph
		const service = graph.lazilyTransformingAstService
		const config = this.config

		for (const vertex of order) {
			if (isRange(vertex)) {
				vertex.clearCache()

				continue
			}

			if (!isFormula(vertex)) continue

			const address = vertex.getAddress(service)
			const previous = vertex.valueOrUndef()
			const value = this.evaluateAst(vertex.getFormula(service), {
				formulaAddress: address,
				arraysFlag: config.useArrayArithmetic,
				formulaVertex: vertex
			})
			const next = vertex.setCellValue(displayedValue(address, value === EmptyValue && config.evaluateNullToZero ? 0 : value))

			if (next !== previous) valueSet(graph, address, next, previous)
		}
	}

	// Sets every cell of the cone and every input back to what it held, the blocks' kept results dropped.
	private restore(order: readonly Vertex[], saved: readonly unknown[], inputs: readonly (Input | undefined)[]): void {
		const graph = this.dependencyGraph
		const service = graph.lazilyTransformingAstService

		for (let k = 0; k < order.length; k++) {
			const vertex = order[k] as Vertex

			if (!isFormula(vertex)) continue

			const previous = vertex.valueOrUndef()
			const held = saved[k] as Parameters<Formula["setCellValue"]>[0]

			vertex.setCellValue(held)

			if (previous !== held) valueSet(graph, vertex.getAddress(service), held, previous)
		}

		for (const vertex of order) if (isRange(vertex)) vertex.clearCache()

		for (const input of inputs) {
			if (input === undefined) continue

			const vertex = input.vertex
			const previous = graph.getCellValue(input.address)

			if (isValue(vertex)) vertex.parsedValue = input.held
			else if (isFormula(vertex)) vertex.setCellValue(input.held as Parameters<Formula["setCellValue"]>[0])
			else Reflect.deleteProperty(vertex, "getCellValue")

			const held = graph.getCellValue(input.address)

			if (previous !== held) valueSet(graph, input.address, held, previous)
		}
	}
}
