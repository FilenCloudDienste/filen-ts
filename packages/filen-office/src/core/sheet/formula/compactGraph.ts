import { HyperFormula } from "hyperformula"

// What HyperFormula's graph spends per vertex, and the time its topological sort takes, made smaller.
//
// Every cell the engine holds is a vertex with an array of the vertices that read it. Most hold none or one: a value
// cell read by one formula or range, a formula nothing reads. Here a vertex with no edges holds one frozen empty array,
// and one with a single edge a frozen array of that edge, shared by consecutive vertices linked to the same vertex (the
// nine cells of a row one SUM reads). An array of a few edges is replaced by one of exactly their length (copying at
// most MAX_COPIED ids), never grown in place while shared; a removed edge replaces a shared array. The arrays are
// written only through the graph's own methods (HyperFormula is pinned exactly), which are those replaced here or
// replace the array.
//
// Every range vertex makes two maps and a set for function results, criteria results and the ranges whose criteria
// results build on it, which most ranges never fill or fill with one function's result. Here they start as shared
// empty ones, a first function result is held alone (a map past it), and clearing gives the shared empty ones back.
// The caches are written only through the range vertex's own methods, which keep a shared empty one empty.
//
// A value cell's vertex holds its value twice, as given and as parsed, which for a number are the same number boxed
// twice (V8 boxes each double it stores). Here the given value is kept only where it differs from the parsed one.
//
// The topological sort of a whole calculation (the build, a recalculation of the workbook) is HyperFormula's own walk
// and order with typed arrays instead of its sparse arrays and an array allocated per vertex visited, which took about
// half of a build. A small partial run keeps HyperFormula's, whose memory is the part of the graph it visits.
//
// A removed vertex takes the ranges and empty cells only it read with it. HyperFormula looks for them in time quadratic
// in the cells of a range (it drains a Set from its front) and filters every reader of each one to know whether any is
// left. Here they are one list walked once, and the first reader answers.

// The edges past which an array of them is grown in place (its growth then wastes a third of it at most).
const MAX_COPIED = 8

// A partial run reaching at least this share of the graph's vertices (as 1/n) sorts with typed arrays.
const TYPED_SORT_SHARE = 8

// The HyperFormula release whose graph, value and range vertex internals the methods below copy or replace.
const ENGINE_VERSION = "3.5.0"

export interface Vertex {
	idInGraph?: number
}

interface Address {
	readonly sheet: number
	readonly row: number
	readonly col: number
}

// What a vertex reads: the vertex, and its cell (or the range it holds).
type Dependency = readonly [Address | object, Vertex]

interface GraphPrototype {
	nodesSparseArray: (Vertex | undefined)[]
	edgesSparseArray: (readonly number[])[]
	// The frozen single-edge array given last (compact graph's own).
	lastSingle?: readonly number[]
	addEdge(from: Vertex | number, to: Vertex | number): void
	addNodeIfNotExists(node: Vertex): number
	removeEdge(from: Vertex | number, to: Vertex | number): void
	removeEdgeIfExists(from: Vertex | number, to: Vertex | number): void
	getTopSortedWithSccSubgraphFrom(
		nodes: readonly Vertex[],
		operate: (vertex: Vertex) => boolean,
		onCycle: (vertex: Vertex) => void
	): { sorted: Vertex[]; cycled: Vertex[] }
	missingNodeError(node: Vertex | number): Error
	hasNode(node: Vertex): boolean
	adjacentNodesCount(node: Vertex): number
	// What the node read, as an array of its own.
	removeNode(node: Vertex): Dependency[]
}

interface DependencyGraphPrototype {
	readonly graph: GraphPrototype
	readonly rangeMapping: { removeVertexIfExists(vertex: RangeVertex): void }
	readonly addressMapping: { removeCell(address: Address): void }
	removeVertexAndCleanupDependencies(vertex: Vertex): void
	cleanupPlaceholderSheets(sheets: ReadonlySet<number>): void
}

type VertexClass<T extends Vertex> = abstract new (...args: never[]) => T

// What a range vertex's function results are read and counted through (a Map, or OneFunction).
interface FunctionCache {
	readonly size: number
	get(name: string): unknown
}

interface ValueVertex extends Vertex {
	parsedValue: unknown
	rawValue: unknown
	// The given value where it differs from the parsed one (compact graph's own), else SAME_VALUE.
	given?: unknown
}

const SAME_VALUE = Symbol("same as parsed")

interface RangeVertex extends Vertex {
	readonly sheet: number
	functionCache: FunctionCache
	criterionFunctionCache: Map<string, Map<string, unknown>>
	dependentCacheRanges: Set<RangeVertex>
	setFunctionValue(name: string, value: unknown): void
	setCriterionFunctionValues(key: string, values: Map<string, unknown>): void
	addDependentCacheRange(range: RangeVertex): void
	clearCache(): void
}

// A range vertex's one function result.
class OneFunction implements FunctionCache {
	declare readonly name: string
	declare value: unknown

	constructor(name: string, value: unknown) {
		this.name = name
		this.value = value
	}

	get size(): number {
		return 1
	}

	get(name: string): unknown {
		return name === this.name ? this.value : undefined
	}
}

// The caches a range vertex starts with: never written (the methods below replace them first).
const NO_FUNCTIONS: FunctionCache = new Map<string, unknown>()
const NO_CRITERIA: RangeVertex["criterionFunctionCache"] = new Map()
const NO_DEPENDENTS: RangeVertex["dependentCacheRanges"] = new Set()

// The edges of a vertex nothing reads.
const NO_EDGES: readonly number[] = Object.freeze([])

function idOf(node: Vertex | number): number | undefined {
	return typeof node === "number" ? node : node.idInGraph
}

// The array of the one edge to `to`, shared with the vertex last given one to the same vertex: the cells of a range
// (or read by one formula) are linked to it one after another.
function single(graph: GraphPrototype, to: number): readonly number[] {
	const last = graph.lastSingle

	if (last !== undefined && last[0] === to) return last

	const edges = Object.freeze([to])

	graph.lastSingle = edges

	return edges
}

// Removes the edge from `from` to `to`; whether it was there.
function cut(graph: GraphPrototype, from: number, to: number): boolean {
	const edges = graph.edgesSparseArray[from]

	if (edges === undefined) return false

	const index = edges.indexOf(to)

	if (index === -1) return false

	if (Object.isFrozen(edges)) {
		const rest = edges.slice()

		rest.splice(index, 1)
		graph.edgesSparseArray[from] = rest.length === 0 ? NO_EDGES : rest
	} else (edges as number[]).splice(index, 1)

	return true
}

// Whether any vertex reads this one of the graph. Its first edge is almost always to one still there; where it is not,
// the count drops the edges to removed vertices.
function isRead(graph: GraphPrototype, node: Vertex): boolean {
	const first = graph.edgesSparseArray[node.idInGraph as number]?.[0]

	return (first !== undefined && graph.nodesSparseArray[first] !== undefined) || graph.adjacentNodesCount(node) > 0
}

// Visit states (HyperFormula's TopSort NodeVisitStatus, plus 0 for none).
const ON_STACK = 1
const PROCESSED = 2
const POPPED = 3

// HyperFormula's TopSort.getTopSortedWithSccSubgraphFrom (an iterative Tarjan walk from each modified vertex, last
// first, then the order read back marking what each vertex operated on reaches), with the same walk, order and calls.
export function typedTopSort(
	graph: Pick<GraphPrototype, "nodesSparseArray" | "edgesSparseArray">,
	modified: readonly Vertex[],
	operate: (vertex: Vertex) => boolean,
	onCycle: (vertex: Vertex) => void
): { sorted: Vertex[]; cycled: Vertex[] } {
	const nodes = graph.nodesSparseArray
	const edges = graph.edgesSparseArray
	const size = nodes.length
	const entrance = new Int32Array(size).fill(-1)
	const low = new Int32Array(size)
	const parent = new Int32Array(size).fill(-1)
	const status = new Uint8Array(size)
	// 1: in a found component; 2: in one of more than one vertex.
	const component = new Uint8Array(size)
	const order = new Int32Array(size)
	let ordered = 0
	let time = 0
	const walk: number[] = []
	const components: number[] = []
	const starts: number[] = []

	for (const node of modified) if (node.idInGraph !== undefined) starts.push(node.idInGraph)

	starts.reverse()

	for (const start of starts) {
		if (status[start] !== 0) continue

		status[start] = ON_STACK
		walk.push(start)

		while (walk.length > 0) {
			const u = walk[walk.length - 1] as number
			const state = status[u]

			if (state === ON_STACK) {
				entrance[u] = time
				low[u] = time
				time++
				components.push(u)

				const out = edges[u] ?? NO_EDGES

				for (let index = 0; index < out.length; index++) {
					const t = out[index]

					if (t === undefined || nodes[t] === undefined || entrance[t] !== -1) continue

					walk.push(t)
					parent[t] = u
					status[t] = ON_STACK
				}

				status[u] = PROCESSED
			} else if (state === PROCESSED) {
				let lowest = entrance[u] as number
				const out = edges[u] ?? NO_EDGES

				for (let index = 0; index < out.length; index++) {
					const t = out[index]

					if (t === undefined || nodes[t] === undefined || component[t] !== 0) continue

					lowest = Math.min(lowest, (parent[t] === u ? low[t] : entrance[t]) as number)
				}

				low[u] = lowest

				if (lowest === entrance[u]) {
					const first = ordered
					let t: number

					do {
						t = components.pop() as number
						component[t] = 1
						order[ordered++] = t
					} while (t !== u)

					if (ordered - first > 1) for (let index = first; index < ordered; index++) component[order[index] as number] = 2
				}

				walk.pop()
				status[u] = POPPED
			} else walk.pop()
		}
	}

	// What is calculated: the modified vertices, and what an operated-on (or circular) vertex reads into.
	const due = new Uint8Array(size)

	for (const start of starts) due[start] = 1

	const sorted: Vertex[] = []
	const cycled: Vertex[] = []
	const reached: number[] = []

	for (let index = ordered - 1; index >= 0; index--) {
		const t = order[index] as number
		const out = edges[t] ?? NO_EDGES
		let circular = component[t] === 2

		// What it reads into, read before its own calculation (which may add vertices and edges).
		reached.length = 0

		for (let at = 0; at < out.length; at++) {
			const s = out[at]

			if (s === undefined || nodes[s] === undefined) continue
			if (s === t) circular = true

			reached.push(s)
		}

		const node = nodes[t] as Vertex

		if (circular) {
			cycled.push(node)
			onCycle(node)
		} else {
			sorted.push(node)

			if (due[t] === 0 || !operate(node)) continue
		}

		for (const s of reached) if (s < size) due[s] = 1
	}

	return { sorted, cycled }
}

let installed = false

// Installs the above once. HyperFormula's graph, value, range and empty vertex classes are found from a throwaway engine.
export function installCompactGraph(licenseKey: string): void {
	if (installed) return
	if (HyperFormula.version !== ENGINE_VERSION)
		throw new Error(`spreadsheet: the engine's graph is patched for HyperFormula ${ENGINE_VERSION}, not ${HyperFormula.version}`)

	installed = true

	const probe = HyperFormula.buildFromArray([[1, "=SUM(A1:A2)"]], { licenseKey })

	try {
		const graph = Object.getPrototypeOf(probe.dependencyGraph.graph) as GraphPrototype
		const [sample] = (
			probe.dependencyGraph as unknown as { rangeMapping: { rangesInSheet(sheet: number): Iterable<unknown> } }
		).rangeMapping.rangesInSheet(0)

		if (sample === undefined || typeof (sample as Partial<RangeVertex>).clearCache !== "function")
			throw new Error("spreadsheet: the engine's range vertex was not found")

		const value = probe.dependencyGraph.addressMapping.getCell({ sheet: 0, row: 0, col: 0 })

		if (value === undefined || !("rawValue" in value) || Object.hasOwn(Object.getPrototypeOf(value) as object, "rawValue"))
			throw new Error("spreadsheet: the engine's value vertex was not found")

		const empty = probe.dependencyGraph.addressMapping.getCell({ sheet: 0, row: 1, col: 0 })

		if (empty === undefined || empty.constructor === value.constructor)
			throw new Error("spreadsheet: the engine's empty vertex was not found")

		const range = Object.getPrototypeOf(sample) as RangeVertex
		const RangeVertexClass = range.constructor as VertexClass<RangeVertex>
		const EmptyVertexClass = empty.constructor as VertexClass<Vertex>
		const dependencyGraph = Object.getPrototypeOf(probe.dependencyGraph) as DependencyGraphPrototype

		// Set in the constructor and setValues after parsedValue; read through getValues.
		Object.defineProperty(Object.getPrototypeOf(value), "rawValue", {
			get(this: ValueVertex): unknown {
				return this.given === SAME_VALUE ? this.parsedValue : this.given
			},
			set(this: ValueVertex, given: unknown) {
				this.given = Object.is(given, this.parsedValue) ? SAME_VALUE : given
			}
		})
		const add = graph.addNodeIfNotExists
		const topSort = graph.getTopSortedWithSccSubgraphFrom

		graph.addEdge = function (from, to) {
			const fromId = idOf(from)
			const toId = idOf(to)

			if (fromId === undefined) throw this.missingNodeError(from)
			if (toId === undefined) throw this.missingNodeError(to)

			const edges = this.edgesSparseArray[fromId] as readonly number[]

			if (edges.length === 0) this.edgesSparseArray[fromId] = single(this, toId)
			else if (edges.includes(toId)) return
			else if (edges.length < MAX_COPIED || Object.isFrozen(edges)) this.edgesSparseArray[fromId] = edges.concat(toId)
			else (edges as number[]).push(toId)
		}

		graph.addNodeIfNotExists = function (node) {
			if (node.idInGraph !== undefined) return node.idInGraph

			if (Object.getPrototypeOf(node) === range) {
				const vertex = node as RangeVertex

				if (vertex.functionCache.size === 0) vertex.functionCache = NO_FUNCTIONS
				if (vertex.criterionFunctionCache.size === 0) vertex.criterionFunctionCache = NO_CRITERIA
				if (vertex.dependentCacheRanges.size === 0) vertex.dependentCacheRanges = NO_DEPENDENTS
			}

			const id = add.call(this, node)

			this.edgesSparseArray[id] = NO_EDGES

			return id
		}

		graph.removeEdge = function (from, to) {
			const fromId = idOf(from)
			const toId = idOf(to)

			if (fromId === undefined) throw this.missingNodeError(from)
			if (toId === undefined) throw this.missingNodeError(to)
			if (!cut(this, fromId, toId)) throw new Error("Edge does not exist")
		}

		graph.removeEdgeIfExists = function (from, to) {
			const fromId = idOf(from)
			const toId = idOf(to)

			if (fromId !== undefined && toId !== undefined) cut(this, fromId, toId)
		}

		graph.getTopSortedWithSccSubgraphFrom = function (nodes, operate, onCycle) {
			return nodes.length * TYPED_SORT_SHARE >= this.nodesSparseArray.length
				? typedTopSort(this, nodes, operate, onCycle)
				: topSort.call(this, nodes, operate, onCycle)
		}

		dependencyGraph.removeVertexAndCleanupDependencies = function (vertex) {
			const graph = this.graph
			const read = graph.removeNode(vertex)
			const sheets = new Set<number>()

			// Grows as it is walked: what a removed range read comes after it.
			for (const [address, node] of read) {
				if (!graph.hasNode(node) || isRead(graph, node)) continue

				if (node instanceof RangeVertexClass) {
					for (const dependency of graph.removeNode(node)) read.push(dependency)

					this.rangeMapping.removeVertexIfExists(node)
					sheets.add(node.sheet)
				} else if (node instanceof EmptyVertexClass) {
					graph.removeNode(node)

					if ("row" in address) {
						this.addressMapping.removeCell(address)
						sheets.add(address.sheet)
					}
				}
			}

			this.cleanupPlaceholderSheets(sheets)
		}

		range.setFunctionValue = function (name, value) {
			const cache = this.functionCache

			if (cache === NO_FUNCTIONS) this.functionCache = new OneFunction(name, value)
			else if (!(cache instanceof OneFunction)) (cache as Map<string, unknown>).set(name, value)
			else if (cache.name === name) cache.value = value
			else
				this.functionCache = new Map([
					[cache.name, cache.value],
					[name, value]
				])
		}

		range.setCriterionFunctionValues = function (key, values) {
			if (this.criterionFunctionCache === NO_CRITERIA) this.criterionFunctionCache = new Map()

			this.criterionFunctionCache.set(key, values)
		}

		range.addDependentCacheRange = function (dependent) {
			if (dependent === this) return
			if (this.dependentCacheRanges === NO_DEPENDENTS) this.dependentCacheRanges = new Set()

			this.dependentCacheRanges.add(dependent)
		}

		range.clearCache = function () {
			this.functionCache = NO_FUNCTIONS
			this.criterionFunctionCache = NO_CRITERIA

			for (const dependent of this.dependentCacheRanges) dependent.criterionFunctionCache = NO_CRITERIA

			this.dependentCacheRanges = NO_DEPENDENTS
		}
	} finally {
		probe.destroy()
	}
}
