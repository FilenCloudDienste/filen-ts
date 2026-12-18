import {
	HyperFormula,
	SheetSizeLimitExceededError,
	type ConfigParams,
	type RawCellContent,
	type SerializedNamedExpression
} from "hyperformula"
import { rawValue } from "./functions/plugin"
import { materialize, provide } from "./providedCells"
import { ProvidedSheet } from "./providedValues"

// HyperFormula's build (BuildEngineFactory.buildEngine: the graph from every cell, the named expressions, then the
// whole calculation) as steps a host can give turns between, with the value cells held apart (providedCells.ts). The
// engine is made over empty sheets, then given what HyperFormula's graph builder gives it (SimpleStrategy.run: a vertex
// for each formula, its dependencies kept) a part at a time, its dependencies joined, its names added, and its
// formulas calculated in the order of the whole graph's topological sort (Evaluator.run), a part at a time. A sheet's
// cell storage is chosen from its formulas' share of the rectangle every cell spans (the engine's policy over all of
// them would make a dense array of every row for a sheet of values).

// The HyperFormula release whose build, graph builder and evaluator this copies.
const ENGINE_VERSION = "3.5.0"

// Cells read, formulas joined or calculated, between yields.
const PART = 4096

// A sheet as the build takes it: its cells by row (a hole is no cell); `values`, where given, its value cells apart
// (but for any `rows` holds), in row-major order, yielding between parts.
export interface BuildSheet {
	readonly name: string
	readonly rows: readonly (readonly (RawCellContent | undefined)[])[]
	readonly values?: ((cell: (row: number, col: number, content: RawCellContent) => void) => Generator<void, void>) | undefined
}

interface Address {
	readonly sheet: number
	readonly col: number
	readonly row: number
}

interface ParseResult {
	readonly ast: unknown
	readonly errors: readonly unknown[]
	readonly dependencies: readonly { absolutize(address: Address): unknown }[]
	readonly hasVolatileFunction: boolean
	readonly hasStructuralChangeFunction: boolean
}

interface ArraySize {
	readonly width: number
	readonly height: number
	isScalar(): boolean
}

interface Vertex {
	idInGraph?: number
}

interface FormulaVertex extends Vertex {
	getAddress(service: unknown): Address
	setCellValue(value: unknown): unknown
}

interface SpillingVertex extends FormulaVertex {
	getRangeOrUndef(): { readonly start: Address; readonly end: Address } | undefined
}

interface Internals {
	readonly _parser: { parse(text: string, address: Address): ParseResult }
	readonly _cellContentParser: { parse(content: unknown): { readonly value?: unknown; readonly formula?: string } }
	readonly _config: { readonly maxRows: number; readonly maxColumns: number; readonly useColumnIndex: boolean }
	readonly _lazilyTransformingAstService: unknown
	readonly _columnSearch: { add(value: unknown, address: Address): void }
	readonly _evaluator: {
		recomputeFormulas(cycled: readonly Vertex[], sorted: readonly Vertex[]): void
		recomputeFormulaVertexValue(vertex: FormulaVertex): unknown
	}
	readonly _crudOperations: {
		ensureItIsPossibleToAddNamedExpression(name: string, expression: RawCellContent, scope?: number): void
		readonly operations: {
			readonly arraySizePredictor: { checkArraySize(ast: unknown, address: Address): ArraySize }
			addNamedExpression(name: string, expression: RawCellContent, scope?: number, options?: unknown): void
		}
	}
	readonly dependencyGraph: {
		readonly addressMapping: {
			readonly mapping: Map<number, unknown>
			createStrategyBasedOnBoundaries(boundaries: { height: number; width: number; fill: number }): unknown
			moveStrategyContent(source: unknown, target: unknown, sheet: number): void
		}
		getSheetId(name: string): number
		getCell(address: Address): unknown
		shrinkArrayToCorner(vertex: unknown): void
		addVertex(address: Address, vertex: Vertex): void
		addArrayVertex(address: Address, vertex: Vertex): void
		markAsVolatile(vertex: Vertex): void
		markAsDependentOnStructureChange(vertex: Vertex): void
		getAndClearContentChanges(): unknown
		processCellDependencies(dependencies: readonly unknown[], vertex: Vertex): void
		topSortWithScc(): { sorted: Vertex[]; cycled: Vertex[] }
	}
}

interface Classes {
	readonly Formula: new (formula: string) => object
	readonly Empty: object
	readonly FormulaVertex: abstract new (...args: never[]) => FormulaVertex
	readonly RangeVertex: abstract new (...args: never[]) => Vertex & { clearCache(): void }
	readonly ArrayVertex: new (ast: unknown, address: Address, size: ArraySize) => FormulaVertex
	readonly ScalarVertex: new (ast: unknown, address: Address, version: number) => FormulaVertex
	readonly ErrorVertex: new (errors: readonly unknown[], formula: string) => Vertex
	readonly Size: new (width: number, height: number) => ArraySize
}

let classes: Classes | null = null

// The engine's classes (not exported), found from a throwaway engine once.
function engineClasses(licenseKey: string): Classes {
	if (classes !== null) return classes
	if (HyperFormula.version !== ENGINE_VERSION)
		throw new Error(`spreadsheet: the engine's build is copied from HyperFormula ${ENGINE_VERSION}, not ${HyperFormula.version}`)

	const probe = HyperFormula.buildFromArray([[1, 2, "=SUM(A1:B1)", "=TRANSPOSE(A1:B1)", "=SUM("]], { licenseKey })

	try {
		const internals = probe as unknown as Internals
		const graph = internals.dependencyGraph
		const formula = internals._cellContentParser.parse("=1")
		const empty = internals._cellContentParser.parse(null)
		const scalar = graph.getCell({ sheet: 0, col: 2, row: 0 }) as FormulaVertex | undefined
		const array = graph.getCell({ sheet: 0, col: 3, row: 0 }) as
			| (FormulaVertex & { readonly array?: { readonly size?: object } })
			| undefined
		const error = graph.getCell({ sheet: 0, col: 4, row: 0 }) as Vertex | undefined
		const [range] = (
			graph as unknown as { rangeMapping: { rangesInSheet(sheet: number): Iterable<Vertex> } }
		).rangeMapping.rangesInSheet(0)
		const size = array?.array?.size

		if (scalar === undefined || array === undefined || error === undefined || range === undefined || size === undefined)
			throw new Error("spreadsheet: the engine's vertex classes were not found")

		const scalarClass = scalar.constructor as Classes["ScalarVertex"]

		classes = {
			Formula: formula.constructor as Classes["Formula"],
			Empty: empty,
			FormulaVertex: Object.getPrototypeOf(scalarClass.prototype as object).constructor as Classes["FormulaVertex"],
			RangeVertex: range.constructor as Classes["RangeVertex"],
			ArrayVertex: array.constructor as Classes["ArrayVertex"],
			ScalarVertex: scalarClass,
			ErrorVertex: error.constructor as Classes["ErrorVertex"],
			Size: size.constructor as Classes["Size"]
		}

		return classes
	} finally {
		probe.destroy()
	}
}

// Whether a dependency is a cell address (not a range or a named expression).
function cellAddress(dependency: unknown): dependency is Address {
	const address = dependency as Partial<Address> & { readonly start?: unknown; readonly name?: unknown }

	return (
		address.start === undefined &&
		address.name === undefined &&
		typeof address.sheet === "number" &&
		typeof address.row === "number" &&
		typeof address.col === "number"
	)
}

// Builds an engine of `sheets` (sheet ids in their order) with `names`, as HyperFormula.buildFromSheets does, yielding
// between parts. Nothing reads the engine before the steps end.
export function* buildSteps(
	sheets: readonly BuildSheet[],
	config: Partial<ConfigParams> & { readonly licenseKey: string },
	names: readonly SerializedNamedExpression[]
): Generator<void, HyperFormula> {
	const { Formula, Empty, FormulaVertex, RangeVertex, ArrayVertex, ScalarVertex, ErrorVertex, Size } = engineClasses(config.licenseKey)
	const record = Object.create(null) as Record<string, RawCellContent[][]>

	for (const sheet of sheets) record[sheet.name] = []

	const engine = HyperFormula.buildFromSheets(record, config)
	const internals = engine as unknown as Internals
	const graph = internals.dependencyGraph
	const parser = internals._parser
	const contents = internals._cellContentParser
	const limits = internals._config

	if (limits.useColumnIndex) throw new Error("spreadsheet: the engine's column index is not held apart")

	let done = 0
	const tick = (): boolean => ++done % PART === 0

	// The value cells, held apart; the extent every cell spans, and how many formulas each sheet has.
	const ids: number[] = []
	const counts: number[] = []
	const held: ProvidedSheet[] = []
	const extents: { readonly height: number; readonly width: number }[] = []

	for (const sheet of sheets) {
		const id = graph.getSheetId(sheet.name)
		const cells = new ProvidedSheet()
		let height = 0
		let width = 0
		let formulas = 0
		// Values the rows hold beside the ones given apart.
		const given: { readonly row: number; readonly col: number; readonly content: RawCellContent }[] = []
		// The row of each column's first cell, -1 for none: the engine's sparse storage keeps its columns in the order
		// their first cells came (which some of its walks run in).
		const firstRows = new Int32Array(limits.maxColumns).fill(-1)
		const value = (row: number, col: number, content: RawCellContent): void => {
			// A number is its own value (the parser makes -0 a 0).
			if (typeof content === "number" && Number.isFinite(content) && !Object.is(content, -0)) cells.add(row, col, content, content)
			else {
				const parsed = contents.parse(content)

				if (parsed === Empty) return
				if (parsed instanceof Formula) throw new Error("spreadsheet: a formula among a sheet's values")

				cells.add(row, col, parsed.value, content)
			}

			height = Math.max(height, row + 1)
			width = Math.max(width, col + 1)

			// Formulas are seen before the values given apart, so a value can come above its column's first formula.
			if (firstRows[col] === -1 || (firstRows[col] as number) > row) firstRows[col] = row
		}

		for (let row = 0; row < sheet.rows.length; row++) {
			const line = sheet.rows[row] ?? []

			for (let col = 0; col < line.length; col++) {
				if (!(col in line)) continue

				const content = line[col] ?? null

				if (typeof content === "string" && content.startsWith("=")) {
					formulas++
					height = Math.max(height, row + 1)
					width = Math.max(width, col + 1)

					if (firstRows[col] === -1 || (firstRows[col] as number) > row) firstRows[col] = row
				} else if (sheet.values === undefined) value(row, col, content)
				else if (content !== null) given.push({ row, col, content })

				if (tick()) yield
			}
		}

		if (sheet.values !== undefined) {
			// The values the rows hold too (a formula cell giving the engine a value in its place), in order among them.
			let next = 0
			const merged = (row: number, col: number, content: RawCellContent): void => {
				for (
					let entry = given[next];
					entry !== undefined && (entry.row < row || (entry.row === row && entry.col < col));
					entry = given[++next]
				)
					value(entry.row, entry.col, entry.content)

				value(row, col, content)
			}
			const steps = sheet.values(merged)

			for (let step = steps.next(); step.done !== true; step = steps.next()) yield

			for (let entry = given[next]; entry !== undefined; entry = given[++next]) value(entry.row, entry.col, entry.content)
		}

		cells.finish()

		if (height > limits.maxRows || width > limits.maxColumns) throw new SheetSizeLimitExceededError()

		const mapping = graph.addressMapping

		const strategy = mapping.createStrategyBasedOnBoundaries({
			height,
			width,
			fill: height * width === 0 ? 0 : formulas / (height * width)
		})
		const columns = (strategy as { readonly mapping?: unknown }).mapping

		if (columns instanceof Map) {
			const order: number[] = []

			for (let col = 0; col < width; col++) if (firstRows[col] !== -1) order.push(col)

			order.sort((a, b) => (firstRows[a] as number) - (firstRows[b] as number) || a - b)

			for (const col of order) columns.set(col, new Map())
		}

		mapping.mapping.set(id, strategy)

		held.push(cells)
		extents.push({ height, width })
		ids.push(id)
		counts.push(formulas)
	}

	// The formulas (SimpleStrategy.run), the value cells not given yet: a formula is added where the engine adds it,
	// before the cells after it, so an array formula spills over the cells it finds (the value cells after it shrink it
	// below, as they would as the engine added them).
	const dependencies = new Map<Vertex, unknown[]>()
	const arrays: Vertex[] = []
	const service = internals._lazilyTransformingAstService
	const sizes = internals._crudOperations.operations.arraySizePredictor
	const shrink = (address: Address): void => {
		const vertex = graph.getCell(address)

		if (vertex instanceof ArrayVertex) graph.shrinkArrayToCorner(vertex)
	}

	for (let index = 0; index < sheets.length; index++) {
		const sheet = sheets[index] as BuildSheet
		const id = ids[index] as number

		if (counts[index] === 0) continue

		for (let row = 0; row < sheet.rows.length; row++) {
			const line = sheet.rows[row] ?? []

			for (let col = 0; col < line.length; col++) {
				const content = line[col]

				if (!(col in line) || typeof content !== "string") continue

				const parsed = contents.parse(content)

				if (!(parsed instanceof Formula)) continue

				const formula = parsed.formula as string
				const address: Address = { sheet: id, col, row }
				const result = parser.parse(formula, address)

				shrink(address)

				if (result.errors.length > 0) graph.addVertex(address, new ErrorVertex(result.errors, formula))
				else {
					const size = sizes.checkArraySize(result.ast, address)
					const absolute = result.dependencies.map(dependency => dependency.absolutize(address))

					if (size.isScalar()) {
						const vertex = new ScalarVertex(result.ast, address, 0)

						dependencies.set(vertex, absolute)
						graph.addVertex(address, vertex)

						if (result.hasVolatileFunction) graph.markAsVolatile(vertex)
						if (result.hasStructuralChangeFunction) graph.markAsDependentOnStructureChange(vertex)
					} else {
						const vertex = new ArrayVertex(result.ast, address, new Size(size.width, size.height))

						dependencies.set(vertex, absolute)
						graph.addArrayVertex(address, vertex)
						arrays.push(vertex)
					}
				}

				if (tick()) yield
			}
		}
	}

	ids.forEach((id, index) => {
		const cells = held[index] as ProvidedSheet

		if (cells.size > 0) provide(graph, id, cells)
	})

	for (const array of arrays) {
		const range = (array as SpillingVertex).getRangeOrUndef()
		const cells = range === undefined ? undefined : held[ids.indexOf(range.start.sheet)]

		if (range === undefined || cells === undefined) continue

		const { start, end } = range

		// The first value cell over the array that still holds it shrinks it to its corner.
		cells.forEachIn(start.row, end.row, start.col, end.col, (row, col) => shrink({ sheet: start.sheet, col, row }))
	}

	graph.getAndClearContentChanges()

	// Value cells a formula reads by address alone are vertices of their own before any range is joined.
	const direct: Address[] = []

	for (const list of dependencies.values()) for (const dependency of list) if (cellAddress(dependency)) direct.push(dependency)

	const before = held.map(cells => cells.size)

	materialize(graph, direct)

	// The storage a sheet's cells with a vertex fill (the engine's choice, which it makes from every cell it is given):
	// its formulas, and the values they read by address.
	ids.forEach((id, index) => {
		const made = (before[index] as number) - (held[index] as ProvidedSheet).size
		const { height, width } = extents[index] as { height: number; width: number }
		const mapping = graph.addressMapping
		const current = mapping.mapping.get(id)

		if (made === 0 || current === undefined) return

		const strategy = mapping.createStrategyBasedOnBoundaries({
			height,
			width,
			fill: ((counts[index] as number) + made) / (height * width)
		})

		if (Object.getPrototypeOf(strategy) === Object.getPrototypeOf(current)) return

		mapping.moveStrategyContent(current, strategy, id)
		mapping.mapping.set(id, strategy)
	})

	// The engine's sparse storage keeps each column's rows in the order they came, which was row by row.
	if (direct.length > 0)
		for (const id of ids) {
			const columns = (graph.addressMapping.mapping.get(id) as { readonly mapping?: unknown } | undefined)?.mapping

			if (!(columns instanceof Map)) continue

			for (const [col, rows] of columns as Map<number, Map<number, unknown>>) {
				let ascending = true
				let last = -1

				for (const row of rows.keys()) {
					if (row < last) {
						ascending = false
						break
					}

					last = row
				}

				if (!ascending) columns.set(col, new Map([...rows].sort((a, b) => a[0] - b[0])))
			}
		}

	yield

	for (const [vertex, list] of dependencies) {
		graph.processCellDependencies(list, vertex)

		if (tick()) yield
	}

	dependencies.clear()

	const operations = internals._crudOperations

	for (const entry of names) {
		operations.ensureItIsPossibleToAddNamedExpression(entry.name, entry.expression, entry.scope)
		operations.operations.addNamedExpression(entry.name, entry.expression, entry.scope, entry.options)
	}

	yield

	// The whole calculation (Evaluator.run): circles (calculated together by iteration.ts) in one call.
	const { sorted, cycled } = graph.topSortWithScc()
	const evaluator = internals._evaluator

	yield

	if (cycled.length > 0) {
		evaluator.recomputeFormulas(cycled, sorted)

		return engine
	}

	const columns = internals._columnSearch

	for (const vertex of sorted) {
		if (vertex instanceof FormulaVertex) {
			const value = evaluator.recomputeFormulaVertexValue(vertex)

			columns.add(rawValue(value), vertex.getAddress(service))
		} else if (vertex instanceof RangeVertex) vertex.clearCache()

		if (tick()) yield
	}

	return engine
}
