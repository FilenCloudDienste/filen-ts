import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { HyperFormula } from "hyperformula"
import { describe, expect, it, vi } from "vitest"
import { typedTopSort, type Vertex } from "../core/sheet/formula/compactGraph"
import { FormulaEngine, type EngineSheet } from "../core/sheet/formula/index"
import { rng, type Rand } from "./mulberry32"
import { budget, cpuMs } from "./timing"

// The engine's graph kept small (compactGraph.ts): exact or shared edge arrays, range caches shared while empty or
// holding one result, a number value held once, the whole-graph topological sort over typed arrays, and the cleanup of
// what a removed vertex read.

interface RangeVertex {
	readonly range: { readonly start: { readonly row: number; readonly col: number } }
	readonly functionCache: Map<string, unknown>
	readonly criterionFunctionCache: Map<string, unknown>
	readonly dependentCacheRanges: Set<unknown>
}

interface Internals {
	readonly engine: {
		readonly dependencyGraph: {
			readonly graph: { readonly edgesSparseArray: (number[] | undefined)[]; readonly nodesSparseArray: unknown[] }
			readonly rangeMapping: { readonly rangeMapping: Map<number, Map<string, RangeVertex>> }
			readonly addressMapping: {
				getCell(address: { sheet: number; row: number; col: number }): { idInGraph?: number; rawValue?: unknown } | undefined
			}
		}
	}
}

function internals(engine: FormulaEngine): Internals["engine"]["dependencyGraph"] {
	return (engine as unknown as Internals).engine.dependencyGraph
}

function ranges(engine: FormulaEngine): RangeVertex[] {
	return [...(internals(engine).rangeMapping.rangeMapping.get(0)?.values() ?? [])]
}

function edgeArray(engine: FormulaEngine, row: number, col: number): number[] | undefined {
	const graph = internals(engine)
	const id = graph.addressMapping.getCell({ sheet: 0, row, col })?.idInGraph

	if (id === undefined) throw new Error("no vertex")

	return graph.graph.edgesSparseArray[id]
}

function edgesOf(engine: FormulaEngine, row: number, col: number): number[] {
	return (edgeArray(engine, row, col) ?? []).filter(edge => edge !== undefined)
}

// HyperFormula's own sort, which the typed one copies (not among the package's exports).
interface EngineTopSort {
	getTopSortedWithSccSubgraphFrom(
		modified: number[],
		operate: (vertex: Vertex) => boolean,
		onCycle: (vertex: Vertex) => void
	): { sorted: Vertex[]; cycled: Vertex[] }
}

type TopSortClass = new (nodes: (Vertex | undefined)[], edges: (readonly (number | undefined)[] | undefined)[]) => EngineTopSort

function engineTopSort(): TopSortClass {
	const require = createRequire(import.meta.url)
	const module = require(join(dirname(require.resolve("hyperformula")), "DependencyGraph", "TopSort.js")) as { TopSort: TopSortClass }

	return module.TopSort
}

interface RandomGraph {
	readonly nodes: (Vertex | undefined)[]
	readonly edges: (readonly (number | undefined)[] | undefined)[]
}

// A graph as the engine leaves it: removed vertices (holes), edges to removed vertices and holes in edge arrays, self
// loops, shared frozen arrays, chains and circles.
function randomGraph(random: Rand): RandomGraph {
	const size = 1 + Math.floor(random() * 60)
	const nodes: (Vertex | undefined)[] = []
	const edges: (readonly (number | undefined)[] | undefined)[] = []
	let shared: readonly number[] | undefined

	for (let id = 0; id < size; id++) {
		if (random() < 0.1) {
			nodes.push(undefined)
			edges.push(random() < 0.5 ? undefined : [Math.floor(random() * size)])

			continue
		}

		nodes.push({ idInGraph: id })

		const draw = random()

		if (draw < 0.25) edges.push([])
		else if (draw < 0.4 && shared !== undefined) edges.push(shared)
		else {
			const out: (number | undefined)[] = []
			const count = 1 + Math.floor(random() * 4)

			for (let index = 0; index < count; index++) {
				const kind = random()

				if (kind < 0.05) out.push(undefined)
				else if (kind < 0.1) out.push(id)
				else if (kind < 0.6 && id + 1 < size) out.push(id + 1)
				else out.push(Math.floor(random() * size))
			}

			const unique = [...new Set(out)]

			if (unique.length === 1 && unique[0] !== undefined) shared = Object.freeze([unique[0]])

			edges.push(unique)
		}
	}

	return { nodes, edges }
}

interface SortRun {
	readonly sorted: (number | undefined)[]
	readonly cycled: (number | undefined)[]
	readonly calls: string[]
}

function sortRun(
	sort: (
		modified: Vertex[],
		operate: (vertex: Vertex) => boolean,
		onCycle: (vertex: Vertex) => void
	) => { sorted: Vertex[]; cycled: Vertex[] },
	modified: Vertex[],
	changes: ReadonlySet<number>
): SortRun {
	const calls: string[] = []
	const result = sort(
		modified,
		vertex => {
			calls.push(`operate ${String(vertex.idInGraph)}`)

			return changes.has(vertex.idInGraph ?? -1)
		},
		vertex => {
			calls.push(`cycle ${String(vertex.idInGraph)}`)
		}
	)

	return { sorted: result.sorted.map(vertex => vertex.idInGraph), cycled: result.cycled.map(vertex => vertex.idInGraph), calls }
}

interface EngineGraph {
	readonly graph: {
		readonly nodesSparseArray: readonly (Vertex | undefined)[]
		readonly edgesSparseArray: readonly (readonly (number | undefined)[] | undefined)[]
	}
	readonly rangeMapping: { readonly rangeMapping: ReadonlyMap<number, ReadonlyMap<string, Vertex>> }
	readonly addressMapping: { sheetEntries(sheet: number): Iterable<readonly [unknown, Vertex]> }
	readonly sheetMapping: { iterateSheetNames(options: { includePlaceholders: boolean }): Iterable<string> }
}

const RAW_OPTIONS = { licenseKey: "gpl-v3" }
const CLEANUP = "removeVertexAndCleanupDependencies"

function graphPrototype(): object {
	const probe = HyperFormula.buildEmpty(RAW_OPTIONS)

	try {
		return Object.getPrototypeOf(probe.dependencyGraph) as object
	} finally {
		probe.destroy()
	}
}

// HyperFormula's own cleanup, which the replaced one copies: taken before the first FormulaEngine replaces it.
const cleanupPrototype = graphPrototype()
const engineCleanup: unknown = Reflect.get(cleanupPrototype, CLEANUP)

// The graph of a plain engine: its vertices, live edges, ranges, cells and sheets (referenced ones not there included).
function graphState(engine: HyperFormula): unknown {
	const { graph, rangeMapping, addressMapping, sheetMapping } = engine.dependencyGraph as unknown as EngineGraph
	const vertices: unknown[] = []

	graph.nodesSparseArray.forEach((vertex, id) => {
		if (vertex === undefined) return

		const edges = (graph.edgesSparseArray[id] ?? []).filter(to => to !== undefined && graph.nodesSparseArray[to] !== undefined)

		vertices.push([id, vertex.constructor.name, edges])
	})

	return {
		vertices,
		ranges: [...rangeMapping.rangeMapping].map(([sheet, held]) => [sheet, [...held].map(([key, vertex]) => [key, vertex.idInGraph])]),
		cells: engine
			.getSheetNames()
			.map(name => [...addressMapping.sheetEntries(engine.getSheetId(name) ?? -1)].map(([at, vertex]) => [at, vertex.idInGraph])),
		sheets: [...sheetMapping.iterateSheetNames({ includePlaceholders: true })]
	}
}

// A plain engine's graph after each of the edits drawn from `random`.
function editRun(random: Rand): unknown[] {
	const engine = HyperFormula.buildFromSheets({ S: [[1, 2, 3], [4]], T: [[5]] }, RAW_OPTIONS)
	const pick = (count: number): number => Math.floor(random() * count)
	const cell = (): string => `${"ABCD".charAt(pick(4))}${String(1 + pick(6))}`
	const sheet = (): string => ["", "", "", "T!", "Gone!", "Later!"][pick(6)] ?? ""
	const states: unknown[] = []

	const content = (): string | number | null => {
		const kind = random()

		if (kind < 0.3) return null
		if (kind < 0.4) return pick(100)
		if (kind < 0.55) return `=${sheet()}${cell()}+1`
		if (kind < 0.6) return "=Total+1"
		// Ranges from one corner: a longer one builds on a shorter.
		if (kind < 0.85) return `=SUM(${sheet()}A1:B${String(1 + pick(6))})`

		return `=COUNT(${sheet()}C2:D${String(2 + pick(5))})+SUM(${sheet()}A1:B${String(1 + pick(6))})`
	}

	try {
		engine.addNamedExpression("Total", "=SUM(S!$A$1:$B$4)")

		for (let step = 0; step < 40; step++) {
			const kind = random()

			if (kind < 0.88) engine.setCellContents({ sheet: pick(2), row: pick(8), col: 4 + pick(3) }, content())
			else if (kind < 0.92) engine.removeRows(0, [pick(6), 1])
			else if (kind < 0.96) engine.addRows(0, [pick(6), 1])
			else if (!engine.doesSheetExist("Later")) engine.addSheet("Later")

			states.push(graphState(engine))
		}
	} finally {
		engine.destroy()
	}

	return states
}

function withEngine(rows: EngineSheet["rows"], check: (engine: FormulaEngine) => void): void {
	const engine = new FormulaEngine([{ name: "S", rows, formulas: [] }], [])

	try {
		check(engine)
	} finally {
		engine.destroy()
	}
}

describe("compact graph", () => {
	it("shares one empty cache among ranges that cache nothing, and gives a range its own on its first write", () => {
		withEngine(
			[
				[1, 2, "=SUM(A1:B1)"],
				[3, 4, "=SUMPRODUCT(A2:B2,A2:B2)"],
				[5, 6, "=SUMPRODUCT(A3:B3,A3:B3)"]
			],
			engine => {
				const all = ranges(engine)

				expect(all.length).toBeGreaterThanOrEqual(3)

				const empty = all.filter(vertex => vertex.functionCache.size === 0)

				expect(empty.length).toBeGreaterThanOrEqual(2)
				expect(new Set(empty.map(vertex => vertex.functionCache)).size).toBe(1)
				expect(new Set(all.map(vertex => vertex.criterionFunctionCache)).size).toBe(1)
				expect(new Set(all.map(vertex => vertex.dependentCacheRanges)).size).toBe(1)

				const summed = all.find(vertex => vertex.range.start.row === 0)

				expect(summed?.functionCache.size).toBe(1)
				expect(engine.result(0, 0, 2).value).toBe(3)
				expect(engine.result(0, 1, 2).value).toBe(25)

				// An edit clears the range's results: it calculates again from the new value, the shared empty cache untouched.
				engine.set(0, [{ row: 0, col: 0, content: 10 }])

				expect(engine.result(0, 0, 2).value).toBe(12)
				expect(empty.every(vertex => vertex.functionCache.size === 0)).toBe(true)
				expect(all.every(vertex => vertex.criterionFunctionCache.size === 0)).toBe(true)
			}
		)
	})

	it("keeps every edge of a cell read by many formulas, as they are added and removed", () => {
		const rows: EngineSheet["rows"] = [[2]]

		for (let row = 1; row <= 20; row++) rows.push([`=A1*${String(row)}`])

		withEngine(rows, engine => {
			expect(edgesOf(engine, 0, 0)).toHaveLength(20)

			engine.set(0, [{ row: 0, col: 0, content: 3 }])

			for (let row = 1; row <= 20; row++) expect(engine.result(0, row, 0).value).toBe(3 * row)

			engine.set(0, [
				{ row: 3, col: 0, content: 0 },
				{ row: 4, col: 0, content: 0 }
			])

			expect(edgesOf(engine, 0, 0)).toHaveLength(18)

			engine.set(0, [
				{ row: 3, col: 0, content: "=A1+1" },
				{ row: 21, col: 0, content: "=A1-1" }
			])

			expect(edgesOf(engine, 0, 0)).toHaveLength(20)

			engine.set(0, [{ row: 0, col: 0, content: 5 }])

			expect(engine.result(0, 3, 0).value).toBe(6)
			expect(engine.result(0, 4, 0).value).toBe(0)
			expect(engine.result(0, 20, 0).value).toBe(100)
			expect(engine.result(0, 21, 0).value).toBe(4)
		})
	})

	it("keeps a cell's own edges apart from another's as they change", () => {
		withEngine(
			[
				[1, 2, "=A1+B1", "=A1*B1"],
				[3, 4, "=A2+B2", "=C1+C2"]
			],
			engine => {
				const a1 = edgesOf(engine, 0, 0)
				const b1 = edgesOf(engine, 0, 1)

				expect(a1).toHaveLength(2)
				expect(b1).toHaveLength(2)

				engine.set(0, [{ row: 0, col: 3, content: "=B1" }])

				expect(edgesOf(engine, 0, 0)).toHaveLength(1)
				expect(edgesOf(engine, 0, 1)).toHaveLength(2)
				expect(engine.result(0, 1, 3).value).toBe(10)

				engine.set(0, [{ row: 0, col: 1, content: 5 }])

				expect(engine.result(0, 0, 3).value).toBe(5)
				expect(engine.result(0, 1, 3).value).toBe(13)
			}
		)
	})

	it("shares one frozen edge array among the cells of a range, and gives a cell its own at a second edge", () => {
		// Formula cells: value cells read through a range alone are held apart, with no vertex (providedCells.ts).
		withEngine([["=1", "=2", "=3", "=SUM(A1:C1)"]], engine => {
			const shared = edgeArray(engine, 0, 0)

			expect(shared).toHaveLength(1)
			expect(Object.isFrozen(shared)).toBe(true)
			expect(edgeArray(engine, 0, 1)).toBe(shared)
			expect(edgeArray(engine, 0, 2)).toBe(shared)

			engine.set(0, [{ row: 1, col: 0, content: "=A1*2" }])

			expect(edgesOf(engine, 0, 0)).toHaveLength(2)
			expect(edgeArray(engine, 0, 1)).toBe(shared)
			expect(shared).toHaveLength(1)

			engine.set(0, [
				{ row: 0, col: 0, content: 10 },
				{ row: 0, col: 1, content: 20 }
			])

			expect(engine.result(0, 0, 3).value).toBe(33)
			expect(engine.result(0, 1, 0).value).toBe(20)

			// The second edge removed: the first cell's array is its own, the shared one untouched.
			engine.set(0, [{ row: 1, col: 0, content: 0 }])

			expect(edgesOf(engine, 0, 0)).toHaveLength(1)
			expect(shared).toHaveLength(1)

			engine.set(0, [{ row: 0, col: 2, content: 30 }])

			expect(engine.result(0, 0, 3).value).toBe(60)
		})
	})

	it("holds one function result alone, and both past a second", () => {
		withEngine([[1, 2, "=SUM(A1:B1)", "=MAX(A1:B1)"]], engine => {
			const [range] = ranges(engine)

			expect(range?.functionCache.size).toBe(2)
			expect(engine.result(0, 0, 2).value).toBe(3)
			expect(engine.result(0, 0, 3).value).toBe(2)

			engine.set(0, [{ row: 0, col: 1, content: 7 }])

			expect(engine.result(0, 0, 2).value).toBe(8)
			expect(engine.result(0, 0, 3).value).toBe(7)
		})
	})

	it("holds a number value once, and gives back what was given where parsing changed it", () => {
		withEngine([[2.5, -0, "=A1+B1"]], engine => {
			const graph = internals(engine)
			const number = graph.addressMapping.getCell({ sheet: 0, row: 0, col: 0 })
			const negative = graph.addressMapping.getCell({ sheet: 0, row: 0, col: 1 })

			expect(number?.rawValue).toBe(2.5)
			expect(Object.hasOwn(number ?? {}, "rawValue")).toBe(false)
			expect(Object.is(negative?.rawValue, -0)).toBe(true)

			engine.set(0, [{ row: 0, col: 0, content: 4.25 }])

			expect(graph.addressMapping.getCell({ sheet: 0, row: 0, col: 0 })?.rawValue).toBe(4.25)
			expect(engine.result(0, 0, 2).value).toBe(4.25)
		})
	})

	it("sorts a whole calculation as the engine does: chains in order, a circle reported", () => {
		const rows: EngineSheet["rows"] = [[1]]

		for (let row = 1; row < 200; row++) rows.push([`=A${String(row)}+1`])

		rows.push(["=A202+1"], ["=A201+1"])

		withEngine(rows, engine => {
			expect(engine.result(0, 199, 0).value).toBe(200)
			expect(engine.circularChange(-1)?.cells.length).toBeGreaterThan(0)

			engine.set(0, [{ row: 0, col: 0, content: 5 }])

			expect(engine.result(0, 199, 0).value).toBe(204)
		})
	})

	it("sorts exactly as the engine's own sort on random graphs, whole and partial", () => {
		const TopSort = engineTopSort()
		const random = rng(0x5eed)

		for (let run = 0; run < 500; run++) {
			const graph = randomGraph(random)
			const live = graph.nodes.filter((vertex): vertex is Vertex => vertex !== undefined)
			const modified = random() < 0.5 ? live : live.filter(() => random() < 0.3)
			const changes = new Set(live.filter(() => random() < 0.7).map(vertex => vertex.idInGraph ?? -1))
			const expected = sortRun(
				(nodes, operate, onCycle) =>
					new TopSort(graph.nodes, graph.edges).getTopSortedWithSccSubgraphFrom(
						nodes.map(vertex => vertex.idInGraph ?? -1),
						operate,
						onCycle
					),
				modified,
				changes
			)
			const actual = sortRun(
				(nodes, operate, onCycle) =>
					typedTopSort(
						{ nodesSparseArray: graph.nodes, edgesSparseArray: graph.edges as (readonly number[])[] },
						nodes,
						operate,
						onCycle
					),
				modified,
				changes
			)

			expect(actual).toEqual(expected)
		}
	})

	it("cleans up what a removed formula read exactly as the engine does, over random edits", () => {
		withEngine([[1]], () => undefined)

		const replaced: unknown = Reflect.get(cleanupPrototype, CLEANUP)

		expect(replaced).not.toBe(engineCleanup)

		for (let seed = 0; seed < 60; seed++) {
			const actual = editRun(rng(seed))
			let expected: unknown[]

			Reflect.set(cleanupPrototype, CLEANUP, engineCleanup)

			try {
				expected = editRun(rng(seed))
			} finally {
				Reflect.set(cleanupPrototype, CLEANUP, replaced)
			}

			expect(actual).toEqual(expected)
		}
	})

	it("retypes and clears the only formula reading a large range in time linear in its cells", () => {
		const rows: EngineSheet["rows"] = Array.from({ length: 20_000 }, (_, row) => Array.from({ length: 8 }, (_, col) => row * 8 + col))

		withEngine(rows, engine => {
			engine.set(0, [{ row: 0, col: 9, content: "=VLOOKUP(80,A1:H20000,3,0)" }])

			expect(engine.result(0, 0, 9).value).toBe(82)
			expect(ranges(engine)).toHaveLength(1)

			const started = cpuMs()

			engine.set(0, [{ row: 0, col: 9, content: "=VLOOKUP(80,A1:H20000,4,0)" }])

			expect(engine.result(0, 0, 9).value).toBe(83)
			expect(ranges(engine)).toHaveLength(1)

			engine.set(0, [{ row: 0, col: 9, content: null }])

			expect(cpuMs() - started).toBeLessThan(budget(800))
			expect(ranges(engine)).toHaveLength(0)
		})
	})

	it("removes formulas sharing one range without walking all its readers for each", () => {
		const count = 1000
		const rows: EngineSheet["rows"] = Array.from({ length: count }, (_, row) => [
			row + 1,
			`=A${String(row + 1)}/SUM(A$1:A$${String(count)})`
		])

		withEngine(rows, engine => {
			const graph = internals(engine).graph
			const prototype = Object.getPrototypeOf(graph) as { fixEdgesArrayForNode(id: number): readonly number[] }
			const walk = prototype.fixEdgesArrayForNode
			let walked = 0
			const spy = vi.spyOn(prototype, "fixEdgesArrayForNode").mockImplementation(id => {
				walked += graph.edgesSparseArray[id]?.length ?? 0

				return walk.call(graph, id)
			})

			try {
				engine.set(
					0,
					Array.from({ length: count - 1 }, (_, row) => ({ row, col: 1, content: null }))
				)
			} finally {
				spy.mockRestore()
			}

			expect(walked).toBeLessThan(count * 4)
			expect(ranges(engine)).toHaveLength(1)

			// The last reader still follows the range, which goes with it.
			engine.set(0, [{ row: 0, col: 0, content: 2 }])

			expect(engine.result(0, count - 1, 1).value).toBe(count / ((count * (count + 1)) / 2 + 1))

			engine.set(0, [{ row: count - 1, col: 1, content: null }])

			expect(ranges(engine)).toHaveLength(0)
		})
	})
})
