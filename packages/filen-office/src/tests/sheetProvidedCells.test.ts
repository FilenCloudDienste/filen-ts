import { DenseSparseChooseBasedOnThreshold, HyperFormula, type ConfigParams, type RawCellContent } from "hyperformula"
import { describe, expect, it } from "vitest"
import { FormulaEngine, type EngineSheet } from "../core/sheet/formula/index"
import { isProvided, providedSheet } from "../core/sheet/formula/providedCells"
import { ProvidedSheet } from "../core/sheet/formula/providedValues"
import { buildSteps } from "../core/sheet/formula/slicedBuild"
import { sparseRangeThreshold } from "../core/sheet/formula/sparseRanges"
import { drain } from "../core/slicing"
import type { SheetSession } from "../core/sheet/session"
import type { XlsxDocument } from "../core/xlsx/edit/document"
import { liveHeap } from "./liveHeap"
import { rng, type Rand } from "./mulberry32"
import { expectCollected } from "./retained"
import { BASIC, firstTile, openFixture } from "./sheetSessionFixtures"

// Value cells held apart from the engine's graph (providedCells.ts, providedValues.ts) and the build in steps
// (slicedBuild.ts), against the engine built and changed as HyperFormula does it with every cell a vertex: the same
// values after every build and every change.

const CONFIG: Partial<ConfigParams> & { readonly licenseKey: string } = {
	licenseKey: "gpl-v3",
	useArrayArithmetic: false,
	chooseAddressMappingPolicy: new DenseSparseChooseBasedOnThreshold(0.8),
	evaluateNullToZero: true,
	undoLimit: 0
}

// The engine's patches installed (once, by the first formula engine).
new FormulaEngine([{ name: "S", rows: [[1]], formulas: [] }], []).destroy()

type Sheets = Record<string, RawCellContent[][]>

// `apart`: each sheet's value cells given apart, row by row, as the spreadsheet gives them (the rows hold a hole
// in their place).
function held(sheets: Sheets, apart = false): HyperFormula {
	return drain(
		buildSteps(
			Object.keys(sheets).map(name => {
				const rows = sheets[name] ?? []

				if (!apart) return { name, rows }

				const formulas: RawCellContent[][] = []
				const given: { readonly row: number; readonly col: number; readonly content: RawCellContent }[] = []

				for (let row = 0; row < rows.length; row++) {
					const line = rows[row] ?? []
					const kept: RawCellContent[] = []

					for (let col = 0; col < line.length; col++) {
						const content = line[col] ?? null

						if (typeof content === "string" && content.startsWith("=")) kept[col] = content
						else if (content !== null) given.push({ row, col, content })
					}

					formulas.push(kept)
				}

				function* values(cell: (row: number, col: number, content: RawCellContent) => void): Generator<void, void> {
					for (const entry of given) cell(entry.row, entry.col, entry.content)

					yield
				}

				return { name, rows: formulas, values }
			}),
			CONFIG,
			[]
		)
	)
}

function plain(sheets: Sheets): HyperFormula {
	return HyperFormula.buildFromSheets(sheets, CONFIG)
}

function cellName(row: number, col: number): string {
	return `${String.fromCharCode(65 + col)}${String(row + 1)}`
}

const VALUES: readonly RawCellContent[] = [
	0,
	-0,
	1,
	2.5,
	-7,
	1e20,
	0.1,
	"'text",
	"'",
	"plain",
	"TRUE",
	true,
	false,
	"#DIV/0!",
	"#N/A",
	"12%",
	"$5",
	"'12",
	" 3 "
]

function value(random: Rand): RawCellContent {
	return VALUES[Math.floor(random() * VALUES.length)] ?? 0
}

function formula(random: Rand, rows: number, cols: number, other: string | null): string {
	const row = (): number => Math.floor(random() * rows)
	const col = (): number => Math.floor(random() * cols)
	const area = (): string => {
		const top = row()
		const left = col()
		const bottom = Math.min(rows - 1, top + Math.floor(random() * 6))
		const right = Math.min(cols - 1, left + Math.floor(random() * 3))

		return `${cellName(top, left)}:${cellName(bottom, right)}`
	}
	const letter = String.fromCharCode(65 + col())

	switch (Math.floor(random() * 12)) {
		case 0:
			return `=SUM(${area()})`
		case 1:
			return `=${cellName(row(), col())}*2`
		case 2:
			return `=SUM(${letter}:${letter})`
		case 3:
			return `=COUNTIF(${area()},">1")`
		case 4:
			return `=SUMPRODUCT(${area()})`
		case 5:
			return `=IFERROR(VLOOKUP(${cellName(row(), col())},${area()},1,FALSE),"none")`
		case 6:
			return `=MAX(${area()})+MIN(${area()})`
		case 7:
			return `=COUNTA(${area()})&"|"&COUNTBLANK(${area()})`
		case 8:
			return other === null ? `=AVERAGE(${area()})` : `=SUM('${other}'!${area()})`
		case 9: {
			// A range and the one a row shorter: the engine chains them.
			const top = row()
			const at = col()

			return `=SUM(${cellName(top, at)}:${cellName(top + 2, at)})-SUM(${cellName(top, at)}:${cellName(top + 3, at)})`
		}
		case 10:
			return `=TRANSPOSE(${area()})`
		default:
			return `=IF(ISNUMBER(${cellName(row(), col())}),${cellName(row(), col())},0)`
	}
}

function workbook(random: Rand): Sheets {
	const names = random() < 0.5 ? ["S"] : ["S", "T"]
	const sheets: Sheets = {}

	for (const name of names) {
		const rows: RawCellContent[][] = []
		const height = 4 + Math.floor(random() * 12)
		const width = 2 + Math.floor(random() * 5)

		for (let row = 0; row < height; row++) {
			const line: RawCellContent[] = []

			for (let col = 0; col < width; col++) {
				const draw = random()

				line.push(
					draw < 0.2
						? null
						: draw < 0.4
							? formula(random, height, width, names.find(other => other !== name) ?? null)
							: value(random)
				)
			}

			rows.push(line)
		}

		sheets[name] = rows
	}

	return sheets
}

// Every sheet's values, errors as their text.
function values(engine: HyperFormula): unknown {
	return engine.getSheetNames().map(name => {
		const id = engine.getSheetId(name) ?? -1

		return {
			name,
			dimensions: engine.getSheetDimensions(id),
			values: engine
				.getSheetValues(id)
				.map(row => row.map(cell => (typeof cell === "object" && cell !== null ? String(cell.value) : cell)))
		}
	})
}

// A random change through the engine's own operations.
function change(engine: HyperFormula, random: Rand): void {
	const names = engine.getSheetNames()
	const name = names[Math.floor(random() * names.length)] ?? "S"
	const sheet = engine.getSheetId(name) ?? 0
	const { height, width } = engine.getSheetDimensions(sheet)
	const row = Math.floor(random() * Math.max(1, height + 1))
	const col = Math.floor(random() * Math.max(1, width + 1))

	switch (Math.floor(random() * 12)) {
		case 0:
		case 1:
			engine.setCellContents({ sheet, row, col }, value(random))
			break
		case 10:
			// A sheet removed (what read it shows #REF!) or added back.
			if (names.length > 1) engine.removeSheet(sheet)
			else if (!engine.doesSheetExist("T")) engine.addSheet("T")
			break
		case 11:
			engine.setCellContents({ sheet, row, col }, `=SUM(${String(row + 1)}:${String(row + 2)})`)
			break
		case 2:
			engine.setCellContents({ sheet, row, col }, formula(random, Math.max(height, 2), Math.max(width, 2), null))
			break
		case 3:
			engine.setCellContents({ sheet, row, col }, null)
			break
		case 4:
			if (engine.isItPossibleToAddRows(sheet, [row, 1 + Math.floor(random() * 2)])) engine.addRows(sheet, [row, 1])
			break
		case 5:
			if (height > 1 && engine.isItPossibleToRemoveRows(sheet, [row, 1])) engine.removeRows(sheet, [row, 1])
			break
		case 6:
			if (engine.isItPossibleToAddColumns(sheet, [col, 1])) engine.addColumns(sheet, [col, 1])
			break
		case 7:
			if (width > 1 && engine.isItPossibleToRemoveColumns(sheet, [col, 1])) engine.removeColumns(sheet, [col, 1])
			break
		case 8: {
			// A block of cells written at once.
			const cells = [
				[value(random), value(random)],
				[value(random), formula(random, Math.max(height, 2), Math.max(width, 2), null)]
			]

			engine.setCellContents({ sheet, row, col }, cells)
			break
		}
		default: {
			if (height < 2 || width < 1) break

			const target = Math.floor(random() * height)

			if (
				target !== row &&
				row < height &&
				engine.isItPossibleToMoveCells(
					{ start: { sheet, row, col: 0 }, end: { sheet, row, col: 0 } },
					{ sheet, row: target, col: Math.max(0, width) }
				)
			)
				engine.moveCells(
					{ start: { sheet, row, col: 0 }, end: { sheet, row, col: 0 } },
					{ sheet, row: target, col: Math.max(0, width) }
				)
		}
	}
}

function parity(seeds: number, apart = false): void {
	for (let seed = 1; seed <= seeds; seed++) {
		const random = rng(seed)
		const sheets = workbook(random)
		const reference = plain(structuredClone(sheets))
		const subject = held(structuredClone(sheets), apart)

		try {
			expect(values(subject), `seed ${String(seed)} build`).toEqual(values(reference))

			for (let step = 0; step < 12; step++) {
				let failed: unknown = null
				let refused: unknown = null

				try {
					change(reference, rng(seed * 1000 + step))
				} catch (error) {
					failed = error
				}

				try {
					change(subject, rng(seed * 1000 + step))
				} catch (error) {
					refused = error
				}

				expect(refused === null, `seed ${String(seed)} step ${String(step)}`).toBe(failed === null)

				// The engine failing partway (columns inserted through an array's cells) leaves no state to compare.
				if (failed !== null) break

				expect(values(subject), `seed ${String(seed)} step ${String(step)}`).toEqual(values(reference))
			}
		} finally {
			reference.destroy()
			subject.destroy()
		}
	}
}

describe("value cells held apart", () => {
	// 400 random workbooks each: seconds on a loaded runner.
	it("calculate as the engine with every cell a vertex, through builds and changes", () => {
		parity(400)
	}, 60_000)

	it("calculate as the engine with every cell a vertex, with the value cells given apart", () => {
		parity(400, true)
	}, 60_000)

	it("keep the engine's column order with the value cells given apart, a value above its column's first formula", () => {
		const rows: RawCellContent[][] = [
			["Total", null],
			[1, null],
			[2, 5],
			[3, "=B3*2"],
			[4, null],
			["=SUM(A2:A5)", null]
		]
		const order = (engine: HyperFormula): number[] => {
			const mapping = (
				engine.dependencyGraph.addressMapping.getStrategyForSheetOrThrow(0) as unknown as { readonly mapping?: unknown }
			).mapping

			return mapping instanceof Map ? [...(mapping as Map<number, unknown>).keys()] : []
		}
		const reference = plain({ S: structuredClone(rows) })
		const subject = held({ S: structuredClone(rows) }, true)

		try {
			expect(order(reference)).toEqual([0, 1])
			expect(order(subject)).toEqual(order(reference))
		} finally {
			reference.destroy()
			subject.destroy()
		}
	})

	it("calculate as the engine with every cell a vertex where blocks are joined to their stored cells alone", () => {
		const previous = sparseRangeThreshold(3)

		try {
			parity(200)
		} finally {
			sparseRangeThreshold(previous)
		}
	}, 60_000)

	it("name the ranges reading a held cell as its dependents, as the engine names a vertex's", () => {
		const sheets: Sheets = {
			S: [
				[1, 2, "=SUM(A1:B1)"],
				[3, 4, "=SUM(A1:A2)"],
				[5, 6, "=SUM(A1:A3)"],
				[null, null, "=SUM(B:B)"]
			]
		}
		const reference = plain(structuredClone(sheets))
		const subject = held(structuredClone(sheets))

		try {
			for (const [row, col] of [
				[0, 0],
				[1, 0],
				[2, 0],
				[0, 1],
				[2, 1]
			] as const) {
				const address = { sheet: 0, row, col }
				const key = (entry: unknown): string => JSON.stringify(entry)

				expect(isProvided(subject.dependencyGraph.addressMapping.getCell(address))).toBe(true)
				expect(subject.getCellDependents(address).map(key).sort()).toEqual(reference.getCellDependents(address).map(key).sort())
			}
		} finally {
			reference.destroy()
			subject.destroy()
		}
	})

	it("give a cell a formula reads by its address alone a vertex, and none to a cell read through a range alone", () => {
		const subject = held({ S: [[1, 2, 3, "=A1*2", "=SUM(B1:C1)"]] })

		try {
			const mapping = subject.dependencyGraph.addressMapping

			expect(isProvided(mapping.getCell({ sheet: 0, row: 0, col: 0 }))).toBe(false)
			expect(isProvided(mapping.getCell({ sheet: 0, row: 0, col: 1 }))).toBe(true)
			expect(providedSheet(mapping, 0)?.size).toBe(2)
			expect(subject.getCellValue({ sheet: 0, row: 0, col: 4 })).toBe(5)

			subject.setCellContents({ sheet: 0, row: 0, col: 2 }, 10)

			expect(isProvided(mapping.getCell({ sheet: 0, row: 0, col: 2 }))).toBe(false)
			expect(subject.getCellValue({ sheet: 0, row: 0, col: 4 })).toBe(12)
		} finally {
			subject.destroy()
		}
	})
})

describe("a large sheet's value cells", () => {
	it("take no vertex and about 11 bytes each, given apart as the spreadsheet gives them", () => {
		const rows = 20_000
		const formulas: EngineSheet["rows"] = []

		for (let row = 0; row < rows; row++) {
			const line: EngineSheet["rows"][number] = []

			line[9] = `=SUM(A${String(row + 1)}:I${String(row + 1)})`
			formulas.push(line)
		}

		function* values(cell: (row: number, col: number, content: RawCellContent) => void): Generator<void, void> {
			for (let row = 0; row < rows; row++) {
				for (let col = 0; col < 9; col++) cell(row, col, row * 9 + col + 0.25)

				if (row % 4096 === 0) yield
			}
		}

		const engine = new FormulaEngine([{ name: "S", rows: formulas, formulas: [], values, extent: { height: rows, width: 10 } }], [])

		try {
			const graph = (engine as unknown as { engine: HyperFormula }).engine.dependencyGraph as unknown as {
				readonly graph: { readonly nodesSparseArray: unknown[] }
				readonly addressMapping: object
			}
			const held = providedSheet(graph.addressMapping, 0)

			// A vertex for each formula and the range it reads, none for the values.
			expect(graph.graph.nodesSparseArray.length).toBe(2 * rows)
			expect(held?.size).toBe(9 * rows)
			expect((held?.bytes() ?? 0) / (9 * rows)).toBeLessThan(12)
			expect(engine.result(0, rows - 1, 9).value).toBe(
				[0, 1, 2, 3, 4, 5, 6, 7, 8].reduce((sum, col) => sum + (rows - 1) * 9 + col + 0.25, 0)
			)

			engine.set(0, [{ row: 5, col: 3, content: 1000 }])

			expect(held?.size).toBe(9 * rows - 1)
			expect(engine.result(0, 5, 9).value).toBe([0, 1, 2, 4, 5, 6, 7, 8].reduce((sum, col) => sum + 5 * 9 + col + 0.25, 1000))
		} finally {
			engine.destroy()
		}
	})
})

describe("held value store", () => {
	it("reads, takes and moves cells as a map of them does", () => {
		for (let seed = 1; seed <= 40; seed++) {
			const random = rng(seed)
			const store = new ProvidedSheet()
			const model = new Map<string, number>()
			const key = (row: number, col: number): string => `${String(row)},${String(col)}`
			let height = 0
			let width = 0

			for (let row = 0; row < 1500; row += 1 + Math.floor(random() * (random() < 0.9 ? 2 : 900))) {
				for (let col = 0; col < 40; col += 1 + Math.floor(random() * 8)) {
					const number = Math.round(random() * 1000) / 10

					store.add(row, col, number, number)
					model.set(key(row, col), number)
					height = Math.max(height, row + 1)
					width = Math.max(width, col + 1)
				}
			}

			store.finish()

			for (let step = 0; step < 25; step++) {
				const row = Math.floor(random() * (height + 5))
				const col = Math.floor(random() * (width + 3))
				const count = 1 + Math.floor(random() * 4)
				const moved = new Map<string, number>()

				switch (Math.floor(random() * 5)) {
					case 0:
						expect(store.take(row, col)?.parsed).toBe(model.get(key(row, col)))
						model.delete(key(row, col))
						break
					case 1:
						store.addRows(row, count)

						for (const [at, number] of model) {
							const [r = 0, c = 0] = at.split(",").map(Number)

							moved.set(key(r >= row ? r + count : r, c), number)
						}

						model.clear()
						for (const [at, number] of moved) model.set(at, number)
						height += count
						break
					case 2:
						store.removeRows(row, row + count - 1)

						for (const [at, number] of model) {
							const [r = 0, c = 0] = at.split(",").map(Number)

							if (r < row) moved.set(at, number)
							else if (r >= row + count) moved.set(key(r - count, c), number)
						}

						model.clear()
						for (const [at, number] of moved) model.set(at, number)
						break
					case 3:
						store.addColumns(col, count)

						for (const [at, number] of model) {
							const [r = 0, c = 0] = at.split(",").map(Number)

							moved.set(key(r, c >= col ? c + count : c), number)
						}

						model.clear()
						for (const [at, number] of moved) model.set(at, number)
						width += count
						break
					default:
						store.removeColumns(col, col + count - 1)

						for (const [at, number] of model) {
							const [r = 0, c = 0] = at.split(",").map(Number)

							if (c < col) moved.set(at, number)
							else if (c >= col + count) moved.set(key(r, c - count), number)
						}

						model.clear()
						for (const [at, number] of moved) model.set(at, number)
				}

				expect(store.size, `seed ${String(seed)} step ${String(step)}`).toBe(model.size)

				const seen: string[] = []

				store.forEach((r, c) => seen.push(key(r, c)))
				expect(seen.length).toBe(model.size)

				for (const at of seen) {
					const [r = 0, c = 0] = at.split(",").map(Number)

					expect(store.value(r, c)).toBe(model.get(at))
				}

				for (let probe = 0; probe < 30; probe++) {
					const r = Math.floor(random() * (height + 5))
					const c = Math.floor(random() * (width + 3))

					expect(store.value(r, c)).toBe(model.get(key(r, c)))
				}
			}
		}
	})

	it("keeps text, logical values and errors with the content they were given", () => {
		const store = new ProvidedSheet()
		const error = { type: "DIV_BY_ZERO" }

		store.add(0, 0, "abc", "'abc")
		store.add(0, 1, "abc", "abc")
		store.add(0, 2, true, true)
		store.add(0, 3, true, "TRUE")
		store.add(0, 4, error, "#DIV/0!")
		store.add(0, 5, -0, -0)
		store.finish()

		expect([0, 1, 2, 3, 4, 5].map(col => store.value(0, col))).toEqual(["abc", "abc", true, true, error, -0])
		expect([0, 1, 2, 3, 4].map(col => store.raw(0, col))).toEqual(["'abc", "abc", true, "TRUE", "#DIV/0!"])
		expect(Object.is(store.raw(0, 5), -0)).toBe(true)
	})
})

describe("an engine let go of", () => {
	for (const gone of ["viewOnly", "close"] as const)
		it(`leaves none of its cells in memory (${gone})`, async () => {
			const { session, info } = await openFixture(BASIC)

			// The intent builds the engine after it answers; a call queued behind that build waits for it.
			await session.intent()
			await new Promise(resolve => setTimeout(resolve, 0))
			await firstTile(session, info.sheets[0]?.id ?? 0)

			const document = (): XlsxDocument => (session as unknown as SheetSession<XlsxDocument>).document
			const graph = ((): WeakRef<object> => {
				const inner = (document().engine as unknown as { readonly engine: HyperFormula }).engine

				// What a layout, a query or an edit leaves the lookup at: the cells last read.
				expect(providedSheet(inner.dependencyGraph.addressMapping, 0)).toBeDefined()

				return new WeakRef(inner.dependencyGraph)
			})()

			session[gone]()
			expect(document().engine).toBeNull()
			await liveHeap()
			expectCollected(graph)
			session.close()
		})
})
