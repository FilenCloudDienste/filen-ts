import { EmptyValue, HyperFormula, NoSheetWithIdError } from "hyperformula"
import type { ProvidedSheet } from "./providedValues"

// Value cells the engine reads without a vertex of their own. HyperFormula holds every cell it is given as a vertex
// of its graph (an object, a boxed number, graph and address-mapping slots: about 90 bytes for a number) and joins
// each to the ranges that read it. Here an engine built with them (slicedBuild.ts) keeps a sheet's value cells in a
// ProvidedSheet (typed arrays, about 11 bytes for a number), and its address mapping answers them: the value where a
// formula reads one, a shared stand-in vertex (PROVIDED, a value cell with no edges) where the engine asks what the
// address holds. The graph needs no edge from such a cell: a range reading it is found from the range mapping when
// the cell changes.
//
// A cell becomes a vertex of its own (materialize) before the engine changes it (a value, formula or clearing written
// there, a move, a placeholder sheet merged over it) and where a formula reads it by its address alone; the vertex is
// joined to the ranges whose own join would have reached it (the engine's rangeDependencyQuery: a range chained to the
// one a row shorter joins only its last row; one over an array's cells joins the array) and the engine goes on as it
// would have. Rows and columns inserted or removed move the held cells with the engine's storage; what read the cells
// removed (ranges over them) is marked for recalculation, as the engine marks a removed vertex's readers. A cleared or
// removed sheet makes the cells a range joins vertices first, which the engine then leaves as joined empty cells.

// The HyperFormula release whose address mapping, graph and operations the methods below copy or wrap.
const ENGINE_VERSION = "3.5.0"

interface Address {
	readonly sheet: number
	readonly row: number
	readonly col: number
}

interface CellRange {
	readonly start: Address
	readonly end: Address
	addressInRange(address: Address): boolean
}

interface RangeVertex {
	readonly range: CellRange
	readonly start: Address
	readonly end: Address
	idInGraph?: number
}

interface Vertex {
	idInGraph?: number
	getCellValue?(): unknown
}

interface Strategy {
	getCell(address: Address): Vertex | undefined
	has(address: Address): boolean
	getHeight(): number
	getWidth(): number
}

interface RowsSpan {
	readonly sheet: number
	readonly rowStart: number
	readonly rowEnd: number
}

interface ColumnsSpan {
	readonly sheet: number
	readonly columnStart: number
	readonly columnEnd: number
}

interface AddressMapping {
	readonly mapping: Map<number, Strategy>
	getStrategyForSheetOrThrow(sheet: number): Strategy
	setCell(address: Address, vertex: Vertex): void
	getCell(address: Address, options?: { throwIfSheetNotExists?: boolean; throwIfCellNotExists?: boolean }): Vertex | undefined
	getCellOrThrow(address: Address): Vertex
	getCellValue(address: Address): unknown
	getRawValue(address: Address): unknown
	has(address: Address): boolean
	hasAnyEntries(sheet: number): boolean
	getSheetHeight(sheet: number): number
	getSheetWidth(sheet: number): number
	addRows(sheet: number, row: number, count: number): void
	addColumns(sheet: number, col: number, count: number): void
	removeRows(span: RowsSpan): void
	removeColumns(span: ColumnsSpan): void
	removeSheetIfExists(sheet: number): boolean
	moveCell(source: Address, destination: Address): void
	addSheetOrChangeStrategy(sheet: number, boundaries: object): Strategy
	sheetEntries(sheet: number): Iterable<[Address, Vertex]>
}

interface Graph {
	addNodeIfNotExists(node: Vertex): number
	addEdge(from: Vertex | number, to: Vertex | number): void
	removeEdge(from: Vertex | number, to: Vertex | number): void
	existsEdge(from: Vertex, to: Vertex): boolean
	hasNode(node: Vertex): boolean
	markNodeAsDirty(node: Vertex): void
	adjacentNodes(node: Vertex): Set<Vertex>
	adjacentNodesCount(node: Vertex): number
}

interface DependencyGraph {
	readonly addressMapping: AddressMapping
	readonly graph: Graph
	readonly rangeMapping: {
		rangesInSheet(sheet: number): Iterable<RangeVertex>
		findSmallerRange(range: CellRange): { smallerRangeVertex?: RangeVertex; restRange: CellRange }
	}
	readonly arrayMapping: { getArray(range: CellRange): unknown }
	isPlaceholder(sheet: number): boolean
}

interface GraphPrototype {
	shrinkPossibleArrayAndGetCell(this: DependencyGraph, address: Address): Vertex | undefined
	processCellDependencies(this: DependencyGraph, dependencies: readonly unknown[], end: Vertex): void
	removeRows(this: DependencyGraph, span: RowsSpan): unknown
	removeColumns(this: DependencyGraph, span: ColumnsSpan): unknown
	clearSheet(this: DependencyGraph, sheet: number): void
	mergeSheets(this: DependencyGraph, keep: number, placeholder: number): void
	moveCells(this: DependencyGraph, source: CellRange, toRight: number, toBottom: number, toSheet: number): void
}

interface ClipboardCell {
	readonly type: number
}

interface OperationsPrototype {
	readonly dependencyGraph: DependencyGraph
	setCellContent(this: OperationsPrototype, address: Address, content: unknown): unknown
	getOldContent(this: OperationsPrototype, address: Address): [Address, ClipboardCell]
	getClipboardCell(this: OperationsPrototype, address: Address): ClipboardCell
}

type ValueVertexClass = new (parsed: unknown, raw: unknown) => Vertex

interface ArrayCell extends Vertex {
	getArrayCellValue(address: Address): unknown
}

// The engine's cells held here, by sheet id, keyed by its address mapping.
const providers = new WeakMap<object, Map<number, ProvidedSheet>>()
// The dependency graph of an address mapping holding cells.
const graphs = new WeakMap<object, DependencyGraph>()

// What the address mapping gives for a held cell: a value cell (the engine's class) with no edges, never changed (a
// cell is made a vertex of its own first).
let PROVIDED: Vertex | null = null
let ValueVertex: ValueVertexClass | null = null

// The last sheet providedSheet found (reads come for one sheet after another).
let lastMapping: object | null = null
let lastSheet = -1
let lastCells: ProvidedSheet | undefined = undefined

// The cells held for a sheet of the engine whose address mapping this is, if any.
export function providedSheet(addressMapping: object, sheet: number): ProvidedSheet | undefined {
	if (addressMapping === lastMapping && sheet === lastSheet) return lastCells

	const cells = providers.get(addressMapping)?.get(sheet)

	lastMapping = addressMapping
	lastSheet = sheet
	lastCells = cells

	return cells
}

// Which sheets hold cells changed, or an engine is let go of (which lastMapping would keep whole): providedSheet looks
// again.
export function forgetLast(): void {
	lastMapping = null
	lastCells = undefined
}

// Holds `cells` as `sheet`'s value cells in the engine whose dependency graph this is (slicedBuild.ts, before any
// formula is joined).
export function provide(graph: object, sheet: number, cells: ProvidedSheet): void {
	const addressMapping = (graph as DependencyGraph).addressMapping
	let sheets = providers.get(addressMapping)

	if (sheets === undefined) {
		sheets = new Map()
		providers.set(addressMapping, sheets)
		graphs.set(addressMapping, graph as DependencyGraph)
	}

	sheets.set(sheet, cells)
	forgetLast()
}

// Whether a vertex the address mapping gave stands for a held value cell.
export function isProvided(vertex: unknown): boolean {
	return vertex !== null && vertex === PROVIDED
}

// The cells a range's own join reaches (rangeDependencyQuery): past the range a row shorter it is chained to, none
// where that part is an array's.
function joinPart(graph: DependencyGraph, range: RangeVertex): CellRange | null {
	if (!graph.graph.hasNode(range)) return null

	const { smallerRangeVertex: smaller, restRange } = graph.rangeMapping.findSmallerRange(range.range)
	const part = smaller !== undefined && graph.graph.existsEdge(smaller, range) ? restRange : range.range

	return graph.arrayMapping.getArray(part) === undefined ? part : null
}

// Whether the range's own join reaches `address`.
function joins(graph: DependencyGraph, range: RangeVertex, address: Address): boolean {
	return range.range.addressInRange(address) && joinPart(graph, range)?.addressInRange(address) === true
}

// Makes the held cells at `addresses` (of one sheet) vertices of their own, each joined to the ranges whose own join
// reaches it. Addresses holding none are left.
function materializeIn(graph: DependencyGraph, sheet: number, addresses: readonly Address[]): void {
	const cells = providedSheet(graph.addressMapping, sheet)
	const Vertex = ValueVertex

	if (cells === undefined || cells.size === 0 || Vertex === null) return

	const made: { address: Address; vertex: Vertex }[] = []

	for (const address of addresses) {
		const cell = cells.take(address.row, address.col)

		if (cell === null) continue

		const vertex = new Vertex(cell.parsed, cell.raw)

		graph.graph.addNodeIfNotExists(vertex)
		graph.addressMapping.setCell(address, vertex)
		made.push({ address, vertex })
	}

	if (made.length === 0) return

	if (made.length === 1) {
		const [only] = made as [{ address: Address; vertex: Vertex }]

		for (const range of graph.rangeMapping.rangesInSheet(sheet))
			if (joins(graph, range, only.address)) graph.graph.addEdge(only.vertex, range)

		return
	}

	// Row by row, so each range finds its rows by binary search.
	made.sort((a, b) => a.address.row - b.address.row || a.address.col - b.address.col)

	for (const range of graph.rangeMapping.rangesInSheet(sheet)) {
		const { start, end } = range.range
		let low = 0
		let high = made.length

		while (low < high) {
			const mid = (low + high) >>> 1

			if ((made[mid] as { address: Address }).address.row < start.row) low = mid + 1
			else high = mid
		}

		for (let at = low; at < made.length; at++) {
			const entry = made[at] as { address: Address; vertex: Vertex }

			if (entry.address.row > end.row) break
			if (entry.address.col >= start.col && entry.address.col <= end.col && joins(graph, range, entry.address))
				graph.graph.addEdge(entry.vertex, range)
		}
	}
}

// Makes held cells vertices of their own (materializeIn), any sheets.
export function materialize(graph: object, addresses: readonly Address[]): void {
	const dependencyGraph = graph as DependencyGraph

	if (!providers.has(dependencyGraph.addressMapping)) return

	const bySheet = new Map<number, Address[]>()

	for (const address of addresses) {
		if (providedSheet(dependencyGraph.addressMapping, address.sheet)?.has(address.row, address.col) !== true) continue

		let list = bySheet.get(address.sheet)

		if (list === undefined) {
			list = []
			bySheet.set(address.sheet, list)
		}

		list.push(address)
	}

	for (const [sheet, list] of bySheet) materializeIn(dependencyGraph, sheet, list)
}

// Makes the held cells of a sheet in rows first..last and columns from..to vertices of their own.
function materializeArea(graph: DependencyGraph, sheet: number, first: number, last: number, from: number, to: number): void {
	const cells = providedSheet(graph.addressMapping, sheet)

	if (cells === undefined || !cells.any(first, last, from, to)) return

	const addresses: Address[] = []

	cells.forEachIn(first, last, from, to, (row, col) => addresses.push({ sheet, row, col }))
	materializeIn(graph, sheet, addresses)
}

// Marks for recalculation the ranges of a sheet over rows first..last and columns from..to, where it holds cells
// there (what read them, as the engine marks a removed vertex's readers).
function markReaders(graph: DependencyGraph, sheet: number, first: number, last: number, from: number, to: number): void {
	if (providedSheet(graph.addressMapping, sheet)?.any(first, last, from, to) !== true) return

	for (const range of graph.rangeMapping.rangesInSheet(sheet)) {
		const { start, end } = range.range

		if (start.row <= last && end.row >= first && start.col <= to && end.col >= from) graph.graph.markNodeAsDirty(range)
	}
}

// The ranges whose own join reaches a held cell, as the engine names a cell's readers (getCellDependents).
function readersOf(graph: DependencyGraph, address: Address): { start: Address; end: Address }[] {
	const found: { start: Address; end: Address }[] = []

	for (const range of graph.rangeMapping.rangesInSheet(address.sheet))
		if (joins(graph, range, address)) found.push({ start: range.start, end: range.end })

	return found
}

let installed = false

// Installs the above once, over compactGraph.ts, wholeRanges.ts and sparseRanges.ts (whose methods it wraps).
// HyperFormula's classes are found from a throwaway engine.
export function installProvidedCells(licenseKey: string): void {
	if (installed) return
	if (HyperFormula.version !== ENGINE_VERSION)
		throw new Error(`spreadsheet: the engine's held cells are patched for HyperFormula ${ENGINE_VERSION}, not ${HyperFormula.version}`)

	installed = true

	const probe = HyperFormula.buildFromArray([[1, "=SUM(A1:A2)", "=TRANSPOSE(A1:B1)"]], { licenseKey })

	try {
		const dependencyGraph = probe.dependencyGraph as unknown as DependencyGraph
		const mappingPrototype = Object.getPrototypeOf(dependencyGraph.addressMapping) as AddressMapping
		const graphPrototype = Object.getPrototypeOf(dependencyGraph) as GraphPrototype
		const edges = Object.getPrototypeOf(dependencyGraph.graph) as Graph
		const value = dependencyGraph.addressMapping.getCell({ sheet: 0, row: 0, col: 0 })
		const operations = Reflect.get(Reflect.get(probe, "_crudOperations") as object, "operations") as OperationsPrototype | undefined

		if (value === undefined || !("rawValue" in value)) throw new Error("spreadsheet: the engine's value vertex was not found")
		if (operations === undefined || typeof operations.getClipboardCell !== "function")
			throw new Error("spreadsheet: the engine's operations were not found")

		const clipboardValue = operations.getClipboardCell({ sheet: 0, row: 0, col: 0 }).type

		const array = dependencyGraph.addressMapping.getCell({ sheet: 0, row: 0, col: 2 })

		if (array === undefined || typeof (array as Partial<ArrayCell>).getArrayCellValue !== "function")
			throw new Error("spreadsheet: the engine's array vertex was not found")

		const ArrayVertex = array.constructor as abstract new (...args: never[]) => ArrayCell

		ValueVertex = value.constructor as ValueVertexClass
		PROVIDED = Object.freeze(Object.create(ValueVertex.prototype as object) as Vertex)

		const stand = PROVIDED
		const operationsPrototype = Object.getPrototypeOf(operations) as OperationsPrototype
		const getRawValue = mappingPrototype.getRawValue
		const has = mappingPrototype.has
		const hasAnyEntries = mappingPrototype.hasAnyEntries
		const getSheetHeight = mappingPrototype.getSheetHeight
		const getSheetWidth = mappingPrototype.getSheetWidth
		const addRows = mappingPrototype.addRows
		const addColumns = mappingPrototype.addColumns
		const removeRows = mappingPrototype.removeRows
		const removeColumns = mappingPrototype.removeColumns
		const removeSheet = mappingPrototype.removeSheetIfExists
		const addSheet = mappingPrototype.addSheetOrChangeStrategy

		mappingPrototype.getCell = function (address, options = {}) {
			const strategy = this.mapping.get(address.sheet)

			if (strategy === undefined) {
				if (options.throwIfSheetNotExists === true) throw new NoSheetWithIdError(address.sheet)

				return undefined
			}

			const cell = strategy.getCell(address)

			if (cell !== undefined) return cell
			if (providedSheet(this, address.sheet)?.has(address.row, address.col) === true) return stand
			if (options.throwIfCellNotExists === true) throw new Error("Vertex for address missing in AddressMapping")

			return undefined
		}

		mappingPrototype.getCellOrThrow = function (address) {
			const strategy = this.mapping.get(address.sheet)

			if (strategy === undefined) throw new NoSheetWithIdError(address.sheet)

			const cell = strategy.getCell(address)

			if (cell !== undefined) return cell
			if (providedSheet(this, address.sheet)?.has(address.row, address.col) === true) return stand

			throw new Error("Vertex for address missing in AddressMapping")
		}

		// AddressMapping.getCellValue, a held cell's value where no vertex is. A held cell has no vertex (it is taken
		// out before one is made there): it is looked up first, as reads of values are most of what a calculation reads.
		mappingPrototype.getCellValue = function (address) {
			const held = providedSheet(this, address.sheet)?.value(address.row, address.col)

			if (held !== undefined) return held

			const vertex = this.mapping.get(address.sheet)?.getCell(address)

			if (vertex === undefined) return EmptyValue

			return vertex instanceof ArrayVertex
				? vertex.getArrayCellValue(address)
				: (vertex as { getCellValue(): unknown }).getCellValue()
		}

		mappingPrototype.getRawValue = function (address) {
			const held = providedSheet(this, address.sheet)?.raw(address.row, address.col)

			return held === undefined ? getRawValue.call(this, address) : held
		}

		// A cell moved by the engine's own storage moves (an array's cells put back after columns or rows inserted
		// through it, a placeholder sheet's cells): a held one as a vertex of its own.
		const moveCell = mappingPrototype.moveCell

		mappingPrototype.moveCell = function (source, destination) {
			const graph = graphs.get(this)

			if (graph !== undefined && this.mapping.get(source.sheet)?.getCell(source) === undefined) materialize(graph, [source])

			moveCell.call(this, source, destination)
		}

		mappingPrototype.has = function (address) {
			return has.call(this, address) || providedSheet(this, address.sheet)?.has(address.row, address.col) === true
		}

		mappingPrototype.hasAnyEntries = function (sheet) {
			return hasAnyEntries.call(this, sheet) || (providedSheet(this, sheet)?.size ?? 0) > 0
		}

		mappingPrototype.getSheetHeight = function (sheet) {
			return Math.max(getSheetHeight.call(this, sheet), providedSheet(this, sheet)?.height ?? 0)
		}

		mappingPrototype.getSheetWidth = function (sheet) {
			return Math.max(getSheetWidth.call(this, sheet), providedSheet(this, sheet)?.width ?? 0)
		}

		mappingPrototype.addRows = function (sheet, row, count) {
			addRows.call(this, sheet, row, count)
			providedSheet(this, sheet)?.addRows(row, count)
		}

		mappingPrototype.addColumns = function (sheet, col, count) {
			addColumns.call(this, sheet, col, count)
			providedSheet(this, sheet)?.addColumns(col, count)
		}

		mappingPrototype.removeRows = function (span) {
			removeRows.call(this, span)
			providedSheet(this, span.sheet)?.removeRows(span.rowStart, span.rowEnd)
		}

		mappingPrototype.removeColumns = function (span) {
			removeColumns.call(this, span)
			providedSheet(this, span.sheet)?.removeColumns(span.columnStart, span.columnEnd)
		}

		// A sheet added over a placeholder's storage replaced: it starts with none of the cells held before.
		mappingPrototype.addSheetOrChangeStrategy = function (sheet, boundaries) {
			const before = this.mapping.get(sheet)
			const strategy = addSheet.call(this, sheet, boundaries)

			if (this.mapping.get(sheet) !== before) {
				providers.get(this)?.delete(sheet)
				forgetLast()
			}

			return strategy
		}

		mappingPrototype.removeSheetIfExists = function (sheet) {
			providers.get(this)?.delete(sheet)
			forgetLast()

			return removeSheet.call(this, sheet)
		}

		// The engine's own changes of a cell (a value, formula or parse error written, the cell cleared) start here.
		const shrink = graphPrototype.shrinkPossibleArrayAndGetCell

		graphPrototype.shrinkPossibleArrayAndGetCell = function (address) {
			if (this.addressMapping.getCell(address) === stand) materializeIn(this, address.sheet, [address])

			return shrink.call(this, address)
		}

		// A formula reading a held cell by its address alone is joined to a vertex of the cell's own.
		const process = graphPrototype.processCellDependencies

		graphPrototype.processCellDependencies = function (dependencies, endVertex) {
			if (providers.has(this.addressMapping)) {
				const direct: Address[] = []

				for (const dependency of dependencies) {
					const address = dependency as Partial<Address> & { readonly start?: unknown; readonly name?: unknown }

					if (
						address.start === undefined &&
						address.name === undefined &&
						typeof address.sheet === "number" &&
						typeof address.row === "number" &&
						typeof address.col === "number" &&
						this.addressMapping.getCell(address as Address) === stand
					)
						direct.push(address as Address)
				}

				if (direct.length > 0) materialize(this, direct)
			}

			process.call(this, dependencies, endVertex)
		}

		const removeGraphRows = graphPrototype.removeRows

		graphPrototype.removeRows = function (span) {
			markReaders(this, span.sheet, span.rowStart, span.rowEnd, 0, Number.POSITIVE_INFINITY)

			return removeGraphRows.call(this, span)
		}

		const removeGraphColumns = graphPrototype.removeColumns

		graphPrototype.removeColumns = function (span) {
			markReaders(this, span.sheet, 0, Number.POSITIVE_INFINITY, span.columnStart, span.columnEnd)

			return removeGraphColumns.call(this, span)
		}

		const clearSheet = graphPrototype.clearSheet

		// A sheet cleared (removed): a cell a range joins leaves an empty cell joined to it, as the engine's own does
		// (setCellEmpty), the rest nothing.
		graphPrototype.clearSheet = function (sheet) {
			const cells = providedSheet(this.addressMapping, sheet)

			if (cells !== undefined && cells.size > 0) {
				const joined: Address[] = []

				for (const range of this.rangeMapping.rangesInSheet(sheet)) {
					const part = joinPart(this, range)

					if (part !== null)
						cells.forEachIn(part.start.row, part.end.row, part.start.col, part.end.col, (row, col) =>
							joined.push({ sheet, row, col })
						)
				}

				materializeIn(this, sheet, joined)
				cells.clear()
			}

			clearSheet.call(this, sheet)
		}

		// A placeholder sheet merged into one: the engine reroutes the placeholder's cells to the vertices at their
		// addresses on the sheet.
		const merge = graphPrototype.mergeSheets

		graphPrototype.mergeSheets = function (keep, placeholder) {
			if (providers.has(this.addressMapping)) {
				const addresses: Address[] = []

				for (const [address] of this.addressMapping.sheetEntries(placeholder))
					addresses.push({ sheet: keep, row: address.row, col: address.col })

				materialize(this, addresses)
			}

			merge.call(this, keep, placeholder)
		}

		const moveCells = graphPrototype.moveCells

		graphPrototype.moveCells = function (source, toRight, toBottom, toSheet) {
			if (providers.has(this.addressMapping)) {
				const { start, end } = source

				materializeArea(this, start.sheet, start.row, end.row, start.col, end.col)
				materializeArea(this, toSheet, start.row + toBottom, end.row + toBottom, start.col + toRight, end.col + toRight)
			}

			moveCells.call(this, source, toRight, toBottom, toSheet)
		}

		// A cell written: made a vertex of its own first, so what it held is the old content.
		const setCellContent = operationsPrototype.setCellContent

		operationsPrototype.setCellContent = function (address, content) {
			if (this.dependencyGraph.addressMapping.getCell(address) === stand) materialize(this.dependencyGraph, [address])

			return setCellContent.call(this, address, content)
		}

		// A held cell read as the engine copies a cell (row and column orders, the clipboard, undo): its value.
		const getClipboardCell = operationsPrototype.getClipboardCell

		operationsPrototype.getClipboardCell = function (address) {
			if (this.dependencyGraph.addressMapping.getCell(address) !== stand) return getClipboardCell.call(this, address)

			return {
				type: clipboardValue,
				parsedValue: this.dependencyGraph.addressMapping.getCellValue(address),
				rawValue: this.dependencyGraph.addressMapping.getRawValue(address)
			} as ClipboardCell
		}

		const getOldContent = operationsPrototype.getOldContent

		operationsPrototype.getOldContent = function (address) {
			if (this.dependencyGraph.addressMapping.getCell(address) !== stand) return getOldContent.call(this, address)

			return [address, this.getClipboardCell(address)]
		}

		// The stand-in is no vertex of the graph: an edge from it is none.
		const addEdge = edges.addEdge
		const removeEdge = edges.removeEdge
		const adjacentNodes = edges.adjacentNodes
		const adjacentNodesCount = edges.adjacentNodesCount

		edges.addEdge = function (from, to) {
			if (from !== stand) addEdge.call(this, from, to)
		}

		edges.removeEdge = function (from, to) {
			if (from !== stand) removeEdge.call(this, from, to)
		}

		edges.adjacentNodes = function (node) {
			return node === stand ? new Set() : adjacentNodes.call(this, node)
		}

		edges.adjacentNodesCount = function (node) {
			return node === stand ? 0 : adjacentNodesCount.call(this, node)
		}

		// What reads a held cell: the ranges whose join reaches it.
		const engine = HyperFormula.prototype as unknown as {
			getCellDependents(this: { readonly dependencyGraph: unknown }, address: unknown): unknown[]
		}
		const dependents = engine.getCellDependents

		engine.getCellDependents = function (address) {
			const graph = this.dependencyGraph as DependencyGraph
			const cell = address as Partial<Address> & { readonly start?: unknown }

			if (
				cell.start === undefined &&
				typeof cell.sheet === "number" &&
				typeof cell.row === "number" &&
				typeof cell.col === "number" &&
				graph.addressMapping.getCell(cell as Address) === stand
			)
				return readersOf(graph, cell as Address)

			return dependents.call(this, address)
		}
	} finally {
		probe.destroy()
	}
}
